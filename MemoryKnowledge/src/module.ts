/**
 * Knowledge Module Factory — assembles store / services / engines / workers / restart recovery.
 *
 * Outputs `KnowledgeModule` with all dependencies wired up for the Hono server.
 * Real code-graph worker: git clone/fetch + codegraph indexing.
 * Real wiki worker: LLM ingest via wiki engine.
 */

import { join } from "node:path";
import { mkdirSync, existsSync, rmSync } from "node:fs";
import pLimit from "p-limit";
import simpleGit from "simple-git";

import type { Db } from "./db/client.js";
import { SqliteKnowledgeStore, type IKnowledgeStore } from "./store/index.js";
import { WikiService, type WikiWorker } from "./store/index.js";
import { CodeGraphService, type CodeGraphWorker } from "./store/index.js";
import { BuildQueue } from "./store/index.js";
import {
  createLlmBindingStore,
  resolveLlmConfig,
  type ILlmBindingStore,
} from "./store/llm-binding-store.js";
import { createWikiSourceManager, type WikiSourceManager } from "./engines/wiki/index.js";
import { embeddingFromLlmConfig } from "./engines/wiki/embedding.js";
import { indexProject, openIndex, syncIndex, getStats, closeIndex, checkIndexHealth, type CodeGraphInstance } from "./engines/code/index.js";
import { SourceFetcherRegistry } from "./source-fetcher/index.js";
import { createLogger } from "./logger.js";
import type { LlmConfig } from "./config.js";
import { getGlobalLlmConcurrency } from "./config.js";
import { buildProgressFn } from "./callback.js";
import {
  AutoSyncScheduler,
  resolveAutoSyncConfig,
  type AutoSyncConfig,
  type WikiImporter,
} from "./store/auto-sync-scheduler.js";
import { createCredentialStore } from "./source-auth/credential-store.js";
import type { ICredentialStore } from "./source-auth/types.js";
import type { ISshKeyStore } from "./ssh-key/types.js";
import { isSshUrl, type SshFetchOptions } from "./source-fetcher/ssh-options.js";
import type { GitFetchOptions } from "./source-fetcher/types.js";
import { buildHttpAuth, stripCredentials } from "./code-source/clone-url.js";
import type { GitHttpAuth } from "./code-source/auth-methods/types.js";
import { CodeSourceRegistry } from "./code-source/registry.js";
import { WikiSourceRegistry } from "./wiki-source/registry.js";
import { createWikiImporter } from "./wiki-source/wiki-importer.js";
import { isGitAuthError, explainGitAuthError, isRemoteBranchMissingError } from "./source-fetcher/git-fetcher.js";
import type { CodeGraphRow } from "./store/types.js";

const log = createLogger("knowledge-module");

/** 进程级全局 LLM 并发信号量（跨所有 wiki 的 extract + merge）。 */
export const globalLlmLimit = pLimit(getGlobalLlmConcurrency());

/**
 * 读目录下 `.git` 的 HEAD commit（前 12 位）；没有 .git 或读不了 → undefined。
 *
 * 供本地构建 worker 用：目录是手工放置的代码时通常没有 .git，
 * 这时**不能**判定构建失败，只是没有 commit 可记录。
 */
async function headCommitIfGit(dir: string): Promise<string | undefined> {
  if (!existsSync(join(dir, ".git"))) return undefined;
  try {
    const sha = (await simpleGit(dir).revparse(["HEAD"])).trim();
    return sha ? sha.slice(0, 12) : undefined;
  } catch {
    return undefined;
  }
}

// ───────────────────────── Module Config ─────────────────────────

export interface KnowledgeModuleConfig {
  dataDir: string;
  db: Db;
  /** LLM configuration for wiki ingest. */
  llmConfig: LlmConfig;
  /** TMC callback URL for status notifications (empty = no callback). */
  tmcCallbackUrl?: string;
  /** Optional: externally injected wiki worker (for testing). */
  wikiWorker?: WikiWorker;
  /** Optional: externally injected code worker (for testing). */
  codeWorker?: CodeGraphWorker;
  /**
   * 本地构建 worker（只建索引、不拉取）。用于 `POST /code-graph/build`。
   * 未注入 → 用模块内 realLocalCodeWorker。测试可注入桩。
   */
  localCodeWorker?: CodeGraphWorker;
  /** Optional: externally injected credential store (for testing). */
  credentialStore?: ICredentialStore;
  /**
   * SSH 密钥存储（每用户一对 RSA；SSH 仓库 clone 时经 GIT_SSH_COMMAND 注入）。
   * 未注入 → SSH 仓库注册会在 clone 阶段报「未配置 SSH 公钥」。
   */
  sshKeyStore?: ISshKeyStore;
  /** Optional: wiki 拉取服务（外部 wiki 定时同步用）；未注入 → wiki 同步目标跳过。 */
  wikiImporter?: WikiImporter;
}

export interface CodeGraphInstancePool {
  get(codeGraphId: string): CodeGraphInstance | undefined;
  set(codeGraphId: string, instance: CodeGraphInstance): void;
  delete(codeGraphId: string): void;
  loadIfMissing?(codeGraphId: string, dir: string): Promise<CodeGraphInstance | undefined>;
}

export interface KnowledgeModule {
  wikiService: WikiService;
  cgService: CodeGraphService;
  wikiMgr: WikiSourceManager;
  /** wiki 外部来源注册中心（iWiki 等）。 */
  wikiSourceRegistry: WikiSourceRegistry;
  store: IKnowledgeStore;
  instancePool: CodeGraphInstancePool;
  /** Per-instance LLM routing binding (proxy/byo), keyed by service_id. */
  llmBindingStore: ILlmBindingStore;
  /** Effective LLM + embedding config for a service_id (binding > global env). */
  resolveLlm: (serviceId: string) => LlmConfig;
  /** 定时自动同步调度器（需显式 start/stop）。 */
  autoSyncScheduler: AutoSyncScheduler;
  /** 定时自动同步的解析后配置（挂载 admin 路由时透出）。 */
  autoSyncConfig: AutoSyncConfig;
  /** 外部知识源用户令牌（加密存储，明文不出进程）。 */
  credentialStore: ICredentialStore;
  /** 代码来源 provider 注册中心（前端下拉 + provider 查询）。 */
  codeSourceRegistry: CodeSourceRegistry;
  /** SSH 密钥存储（未配置 sshKeyStore 时为 undefined）。 */
  sshKeyStore?: ISshKeyStore;
}

/**
 * Create Knowledge Module (assembly entry point).
 * - Initialize Store / Service / engines
 * - Mark interrupted tasks as failed
 * - Async restore synced instances
 */
export function createKnowledgeModule(config: KnowledgeModuleConfig): KnowledgeModule {
  const { dataDir, db, llmConfig } = config;

  // Store
  const store = new SqliteKnowledgeStore(db);

  // Per-instance LLM routing binding + resolver (proxy/byo → effective LlmConfig).
  // No binding → global LLM_MODE decides: 'custom' uses global LLM_* direct,
  // 'proxy' (default) blanks creds so ingest fails loudly (no silent fallback).
  const llmBindingStore = createLlmBindingStore(db, {
    rerankSidecarPath: join(dataDir, "llm-rerank-binding.json"),
  });
  const resolveLlm = (serviceId: string): LlmConfig =>
    resolveLlmConfig(serviceId, llmBindingStore.get(serviceId), llmConfig);

  // Instance pool (code-graph) — lazy loading
  const _poolMap = new Map<string, CodeGraphInstance>();
  const instancePool: CodeGraphInstancePool = {
    get(id: string) { return _poolMap.get(id); },
    set(id: string, inst: CodeGraphInstance) { _poolMap.set(id, inst); },
    delete(id: string) { _poolMap.delete(id); },
    async loadIfMissing(id: string, dir: string) {
      if (_poolMap.has(id)) return _poolMap.get(id);
      try {
        const instance = await openIndex(dir);
        _poolMap.set(id, instance);
        log.info(`[code-graph] lazy-loaded instance ${id}`);
        return instance;
      } catch (err) {
        log.warn(`[code-graph] lazy-load failed ${id}: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    },
  };

  // Wiki engine manager
  const wikiMgr = createWikiSourceManager(join(dataDir, "_wiki_engines"));

  // Source fetcher registry (git/local/ftp routing + security validation)
  const fetcherRegistry = new SourceFetcherRegistry();

  // ── 外部来源凭据存储（base64；无密钥；见 §4.1.3） ──
  const credentialStore = config.credentialStore ?? createCredentialStore({ db });

  // ── SSH 密钥存储（每用户一对 RSA；SSH 仓库 clone 时注入 GIT_SSH_COMMAND）──
  const sshKeyStore = config.sshKeyStore;

  // ── 代码来源 provider 注册中心（内置 + 部署启用列表） ──
  const codeSourceRegistry = new CodeSourceRegistry();

  // ── wiki 来源 provider 注册中心（内置 + 部署启用列表） ──
  const wikiSourceRegistry = new WikiSourceRegistry();

  /** 释放并移除 instancePool 中该 code-graph 的句柄（重建/清理目录前调用）。 */
  const releaseCodeGraphInstance = (codeGraphId: string): void => {
    const existing = instancePool.get(codeGraphId);
    if (existing) {
      try { closeIndex(existing); } catch { /* ignore */ }
    }
    instancePool.delete(codeGraphId);
  };

  /**
   * 解析一次拉取/探测所需的 Git 访问上下文：
   *   - cleanUrl：始终剥离 URL 内嵌凭据后的干净地址（origin 永不落 token）
   *   - httpAuth：HTTPS basic/bearer 的 per-command 凭据（由 authMethod 约定生成）
   *   - ssh：SSH 私钥路径（GIT_SSH_COMMAND）
   *   - needsCredential：仅用于 explainGitAuthError 的提示分支
   *
   * 明文 secret 只活在本函数返回值与子进程 env 中，不写盘、不进日志/响应。
   */
  const resolveGitAccess = (params: {
    serviceId: string;
    codeGraphId: string;
    repoUrl: string;
    ownerUserId?: string;
  }): {
    cleanUrl: string;
    httpAuth?: GitHttpAuth;
    ssh?: SshFetchOptions;
    needsCredential: boolean;
  } => {
    const cleanUrl = stripCredentials(params.repoUrl);
    const ref = { type: "code-graph" as const, serviceId: params.serviceId, resourceId: params.codeGraphId };
    let httpAuth: GitHttpAuth | undefined;
    let needsCredential = false;

    const cred = credentialStore.get(ref);
    if (cred) {
      const status = credentialStore.status(ref);
      if (!status) throw new Error(`no credential row for code-graph ${params.codeGraphId}`);
      const provider = codeSourceRegistry.get(status.provider_id);
      if (!provider) {
        throw new Error(
          `code source provider '${status.provider_id}' is not registered (check CODE_SOURCE_ENABLED)`,
        );
      }
      // HTTPS basic/bearer：转成 per-command http.extraHeader 凭据。
      // SSH 地址忽略 HTTP 凭据（私钥走 GIT_SSH_COMMAND）。
      if (!isSshUrl(cleanUrl)) {
        const auth = buildHttpAuth(provider, cleanUrl, {
          secret: cred.secret,
          username: cred.username,
        });
        if (auth) {
          httpAuth = auth;
          needsCredential = true;
        }
      }
    }

    const sshOpts = sshFetchOptionsFor({
      serviceId: params.serviceId,
      ownerUserId: params.ownerUserId,
      repoUrl: cleanUrl,
    });
    return { cleanUrl, httpAuth, ssh: sshOpts?.ssh, needsCredential };
  };

  const gitFetchOptionsFor = (
    access: { httpAuth?: GitHttpAuth; ssh?: SshFetchOptions },
  ): GitFetchOptions | undefined => {
    if (!access.httpAuth && !access.ssh) return undefined;
    const opts: GitFetchOptions = {};
    if (access.ssh) opts.ssh = access.ssh;
    if (access.httpAuth) opts.httpAuth = access.httpAuth;
    return opts;
  };

  /** 把可能混入错误的明文令牌/Authorization 头替换掉，保证日志与 sync_error 不泄漏。 */
  const redactGitError = (
    msg: string,
    access: { httpAuth?: GitHttpAuth },
  ): string => {
    let out = msg;
    const auth = access.httpAuth;
    if (!auth) return out;
    const header = `Basic ${Buffer.from(`${auth.username}:${auth.password}`, "utf8").toString("base64")}`;
    out = out.split(header).join("Basic ***");
    out = out.split(auth.password).join("***");
    try {
      const encoded = encodeURIComponent(auth.password);
      if (encoded && encoded !== auth.password) out = out.split(encoded).join("***");
    } catch {
      // ignore
    }
    return out;
  };

  /**
   * 把 clone 后 .git/config 里 origin 的 URL 确保为干净地址。
   *
   * 新路径从 clone 起就只传 cleanUrl（凭据走 per-command env），这里保留
   * 脱敏步骤用于清理历史遗留/外部写入的带凭据 origin。
   */
  const sanitizeCloneRemote = async (
    dir: string,
    cleanUrl: string,
    serviceId: string,
    codeGraphId: string,
  ): Promise<void> => {
    try {
      await simpleGit(dir).remote(["set-url", "origin", cleanUrl]);
    } catch (err) {
      log.warn("[code-graph] failed to sanitize clone remote", {
        codeGraphId,
        serviceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /**
   * SSH 仓库：解析该资产归属用户的私钥，供 fetch/sync 注入 GIT_SSH_COMMAND。
   *
   * 取不到要抛**可懂**错误 —— 用户可能绕过前端直接调 API 注册了 ssh 仓库，
   * 此时裸抛 ENOENT 会让人无从下手。
   */
  const sshFetchOptionsFor = (params: {
    serviceId: string;
    ownerUserId?: string;
    repoUrl: string;
  }): { ssh: { keyPath: string; knownHostsPath: string } } | undefined => {
    if (!isSshUrl(params.repoUrl)) return undefined;
    const username = params.ownerUserId?.trim();
    if (!username) {
      throw new Error(
        "SSH 仓库缺少归属用户，无法定位 SSH 私钥；请重新注册并确保已登录。",
      );
    }
    if (!sshKeyStore) {
      throw new Error(
        "服务端未启用 SSH 密钥能力（sshKeyStore 未装配），无法拉取 SSH 仓库。",
      );
    }
    const key = sshKeyStore.get(params.serviceId, username);
    if (!key) {
      throw new Error(
        "尚未为该用户生成 SSH 公钥，无法拉取仓库。请先获取 SSH 公钥并在代码平台完成配置后重试。",
      );
    }
    return { ssh: { keyPath: key.keyPath, knownHostsPath: key.knownHostsPath } };
  };

  /**
   * auto-sync 远端变更探测：`git ls-remote` 目标分支 HEAD（前 12 位）。
   * 公开仓 / SSH 私仓 / HTTPS 私仓分别复用 GIT_SSH_COMMAND / http.extraHeader。
   */
  const resolveRemoteHead = async (row: CodeGraphRow): Promise<string | null> => {
    let access: { cleanUrl: string; httpAuth?: GitHttpAuth; ssh?: SshFetchOptions } | undefined;
    try {
      access = resolveGitAccess({
        serviceId: row.service_id,
        codeGraphId: row.code_graph_id,
        repoUrl: row.repo_url,
        ownerUserId: row.owner_user_id ?? row.user_id ?? undefined,
      });
      const fetcher = fetcherRegistry.resolve(access.cleanUrl);
      if (typeof fetcher.remoteHead !== "function") {
        throw new Error(`source fetcher for ${access.cleanUrl} does not support remoteHead`);
      }
      return await fetcher.remoteHead(access.cleanUrl, row.branch, gitFetchOptionsFor(access));
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const safe = redactGitError(raw, access ?? {});
      throw new Error(safe);
    }
  };

  // ── Real code-graph worker: fetch/sync via SourceFetcher + index ──
  const realCodeWorker: CodeGraphWorker = async (ctx) => {
    const { dir, repoUrl, branch, codeGraphId, serviceId, setInternalStatus } = ctx;

    const access = resolveGitAccess({
      serviceId,
      codeGraphId,
      repoUrl,
      ownerUserId: ctx.ownerUserId,
    });

    // Resolve protocol-specific fetcher (validates url: https/ssh whitelist + SSRF blocklist).
    const fetcher = fetcherRegistry.resolve(access.cleanUrl);
    const fetchOpts = gitFetchOptionsFor(access);

    const isExistingRepo = existsSync(join(dir, ".git"));
    let didIncrementalSync = false;
    let version: string | null = null;

    // 增量路径：保留已存在的仓库目录（HTTPS 私仓同样如此，凭据走 per-command
    // env 而非 .git/config）；git sync 失败才回退全量 clone。
    if (isExistingRepo) {
      let gitSynced = false;
      try {
        setInternalStatus("fetching");
        const res = await fetcher.sync(access.cleanUrl, branch, dir, fetchOpts);
        version = res.version;
        gitSynced = true;
      } catch (err) {
        const msg = redactGitError(err instanceof Error ? err.message : String(err), access);
        log.warn(
          `[code-graph] incremental git sync failed for ${codeGraphId}, falling back to fresh clone: ${msg}`,
        );
        releaseCodeGraphInstance(codeGraphId);
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }

      if (gitSynced) {
        try {
          setInternalStatus("indexing");
          const health = await checkIndexHealth(dir);
          if (health.state === "ready") {
            let instance = instancePool.get(codeGraphId);
            if (!instance) instance = await openIndex(dir);
            try {
              await syncIndex(instance);
              instancePool.set(codeGraphId, instance);
            } catch (indexErr) {
              const msg = redactGitError(
                indexErr instanceof Error ? indexErr.message : String(indexErr),
                access,
              );
              log.warn(
                `[code-graph] incremental index sync failed for ${codeGraphId}, rebuilding full index: ${msg}`,
              );
              releaseCodeGraphInstance(codeGraphId);
              const fresh = await indexProject(dir, { forceFull: true });
              instancePool.set(codeGraphId, fresh);
            }
          } else {
            log.warn(
              `[code-graph] index not reusable for ${codeGraphId} (${health.state}${
                "reason" in health ? `: ${health.reason}` : ""
              }), rebuilding full index`,
            );
            releaseCodeGraphInstance(codeGraphId);
            const fresh = await indexProject(dir);
            instancePool.set(codeGraphId, fresh);
          }
          didIncrementalSync = true;
        } catch (indexErr) {
          const msg = redactGitError(
            indexErr instanceof Error ? indexErr.message : String(indexErr),
            access,
          );
          log.warn(
            `[code-graph] incremental index build failed for ${codeGraphId}, falling back to fresh clone: ${msg}`,
          );
          releaseCodeGraphInstance(codeGraphId);
        }
      }
    }

    if (!didIncrementalSync) {
      // 旧目录还在 → 先清掉，否则 clone 到非空目录会失败；同时释放旧索引句柄。
      if (existsSync(dir)) {
        releaseCodeGraphInstance(codeGraphId);
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      mkdirSync(dir, { recursive: true });
      setInternalStatus("cloning");
      let res;
      try {
        res = await fetcher.fetch(access.cleanUrl, branch, dir, fetchOpts);
      } catch (err) {
        const raw = redactGitError(err instanceof Error ? err.message : String(err), access);
        // ★ 顺序要紧：先判「分支不存在」，再判认证。
        //
        // 原因：git 在分支找不到时也会输出 `Could not read from remote repository`，
        // 与认证失败的措辞重叠。若先判认证，分支错误会被误报成「SSH 认证失败」，
        // 让用户去查公钥 —— 而真正要做的只是改个分支名。
        // （fetcher 层的 explainBranchError 已把分支错误转成带远端分支列表的可行动消息。）
        if (isRemoteBranchMissingError(raw)) {
          throw new Error(raw);
        }
        // git 认证/权限错误措辞误导（`could not read Username` = 仓库需要认证），
        // 转成面向用户的提示后再抛，写入 sync_error 供前端展示。
        if (isGitAuthError(raw)) {
          throw new Error(redactGitError(explainGitAuthError(raw, access.needsCredential), access));
        }
        throw new Error(raw);
      }
      version = res.version;
      // 防御式脱敏：新路径 clone 传的是 cleanUrl，origin 本就不含凭据；
      // 仍确保 .git/config 落到干净地址，避免任何遗留令牌驻留磁盘。
      await sanitizeCloneRemote(dir, access.cleanUrl, serviceId, codeGraphId);

      setInternalStatus("indexing");
      releaseCodeGraphInstance(codeGraphId);
      const instance = await indexProject(dir);
      instancePool.set(codeGraphId, instance);
    }

    // commit hash comes from the fetcher's FetchResult (unified after clone / sync)
    const commitHash = version ?? undefined;

    const instance = instancePool.get(codeGraphId);
    const rawStats = instance ? getStats(instance) : undefined;
    const stats = rawStats
      ? { files: rawStats.fileCount ?? rawStats.files ?? 0, nodes: rawStats.nodeCount ?? rawStats.nodes ?? 0, edges: rawStats.edgeCount ?? rawStats.edges ?? 0 }
      : undefined;
    return { commitHash, stats };
  };

  /**
   * 本地目录构建 worker —— **只建索引，不做任何网络拉取**。
   *
   * 供 `POST /code-graph/build` 使用（设计文档 2026-10-12）：目录内容已就位时
   * 默认增量更新索引（已有有效索引走 cg.sync()），显式 forceFull 才全量重建；
   * 也可把 failed 的资源修复为 ready。
   *
   * 与 realCodeWorker 的关键差异：没有 clone / fetch / 凭据 / SSRF 任何环节，
   * 因此不会因网络、分支、令牌问题失败 —— 失败只可能是目录本身有问题。
   */
  const realLocalCodeWorker: CodeGraphWorker = async (ctx) => {
    const { dir, codeGraphId, setInternalStatus } = ctx;

    // 目录校验：build() 入队前已查过一次，这里再查是防「入队后到执行前」被删。
    if (!existsSync(dir)) {
      throw new Error(`代码目录不存在，无法构建：${dir}`);
    }

    setInternalStatus("indexing");
    // 先释放主线程旧的索引句柄，避免 worker 线程写入时与旧连接冲突/指向被替换的 db。
    releaseCodeGraphInstance(codeGraphId);
    const instance = await indexProject(dir, { forceFull: ctx.forceFull === true });
    instancePool.set(codeGraphId, instance);

    const rawStats = getStats(instance);
    const stats = rawStats
      ? { files: rawStats.fileCount ?? rawStats.files ?? 0, nodes: rawStats.nodeCount ?? rawStats.nodes ?? 0, edges: rawStats.edgeCount ?? rawStats.edges ?? 0 }
      : undefined;

    // commitHash：目录里带 .git 就读一下，没有或读不了就留空 —— 不因此判失败。
    return { commitHash: await headCommitIfGit(dir), stats };
  };

  // ── Real wiki worker: ingest via wiki engine ──
  const realWikiWorker: WikiWorker = async (ctx) => {
    const { wikiId, serviceId, teamId, dir, setInternalStatus, ingestRunId } = ctx;
    setInternalStatus("ingesting");

    // Per-instance LLM routing (proxy/byo/global fallback), keyed by service_id.
    const effectiveLlm = resolveLlm(serviceId);
    // 进度只推 Panel（Panel 内存 store + wiki/get 聚合）；KS 不落进度态
    const onProgress = config.tmcCallbackUrl
      ? buildProgressFn(config.tmcCallbackUrl, wikiId, serviceId, teamId, ingestRunId)
      : undefined;
    wikiMgr.init({ name: wikiId, path: dir });
    await wikiMgr.ingest(
      wikiId,
      {
        protocol: effectiveLlm.protocol,
        provider: effectiveLlm.provider,
        apiKey: effectiveLlm.apiKey,
        model: effectiveLlm.model,
        customEndpoint: effectiveLlm.baseUrl,
        maxContextSize: effectiveLlm.maxTokens,
        timeoutMs: effectiveLlm.timeoutMs,
        stream: effectiveLlm.stream ?? false,
      },
      {
        onProgress,
        globalLlmLimit,
        embedding: embeddingFromLlmConfig(effectiveLlm),
      },
    );
    setInternalStatus("rebuilding-index");

    const pages = wikiMgr.getPages(wikiId);
    return { pageCount: pages.length };
  };

  // Services (shared BuildQueue for serial wiki + code tasks)
  const callbackConfig = config.tmcCallbackUrl
    ? { tmcCallbackUrl: config.tmcCallbackUrl, resolveLlm }
    : undefined;

  const sharedQueue = new BuildQueue();
  const wikiService = new WikiService({
    store,
    dataRoot: dataDir,
    worker: config.wikiWorker ?? realWikiWorker,
    queue: sharedQueue,
    logger: { info: log.info.bind(log), warn: log.warn.bind(log), error: log.error.bind(log) },
    callbackConfig,
  });
  const cgService = new CodeGraphService({
    store,
    dataRoot: dataDir,
    worker: config.codeWorker ?? realCodeWorker,
    // 本地构建 worker（POST /code-graph/build 用）：只建索引、不拉取。可注入便于测试。
    localWorker: config.localCodeWorker ?? realLocalCodeWorker,
    queue: sharedQueue,
    logger: { info: log.info.bind(log), warn: log.warn.bind(log), error: log.error.bind(log) },
    callbackConfig,
    // 释放 code-graph 内存资源（008 delete 清理）：从 pool 移除并关闭索引句柄。幂等。
    releaseInstance: (codeGraphId: string) => {
      const inst = instancePool.get(codeGraphId);
      if (inst) closeIndex(inst);
      instancePool.delete(codeGraphId);
    },
    credentialStore,
    codeSourceRegistry,
  });

  // Restart recovery: mark interrupted tasks as failed
  const interrupted = store.markInterruptedAsFailed();
  if (interrupted > 0) {
    log.info(`marked ${interrupted} interrupted tasks as failed`);
  }

  // Background restore of synced instances (non-blocking)
  void (async () => {
    // Code-graph: lazy loading, just fix stats on startup
    try {
      const allSynced = store.listSyncedCodeGraphs();
      for (const row of allSynced) {
        const dir = join(dataDir, row.service_id, row.team_id, row.code_graph_id);
        try {
          const instance = await openIndex(dir);
          instancePool.set(row.code_graph_id, instance);
          const rawStats = getStats(instance);
          if (rawStats) {
            const statsJson = JSON.stringify({
              files: rawStats.fileCount ?? rawStats.files ?? 0,
              nodes: rawStats.nodeCount ?? rawStats.nodes ?? 0,
              edges: rawStats.edgeCount ?? rawStats.edges ?? 0,
            });
            store.updateCodeGraphStatus(row.service_id, row.code_graph_id, { stats_json: statsJson });
          }
          log.info(`[code-graph] restored ${row.code_graph_id}`);
        } catch (err) {
          log.warn(`[code-graph] failed to restore ${row.code_graph_id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      log.info(`[code-graph] ${allSynced.length} synced instances restored`);
    } catch (err) {
      log.warn(`[code-graph] restore scan failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Wiki: register to engine manager
    try {
      const allSyncedWikis = store.listSyncedWikis();
      for (const row of allSyncedWikis) {
        const dir = join(dataDir, row.service_id, row.team_id, row.wiki_id);
        try {
          wikiMgr.init({ name: row.wiki_id, path: dir });
          const pages = wikiMgr.getPages(row.wiki_id);
          if (pages.length > 0) {
            store.updateWikiStatus(row.service_id, row.wiki_id, { page_count: pages.length });
          }
          // Upgrade path: old index.db has no page_chunk. Backfill chunks and
          // (when configured) vectors from raw/sources without calling the LLM.
          const evidence = await wikiMgr.ensureEvidence(
            row.wiki_id,
            embeddingFromLlmConfig(resolveLlm(row.service_id)),
          );
          log.info(
            `[wiki] restored index ${row.wiki_id} (${pages.length} pages, evidence backfilled=${evidence.backfilled}: ${evidence.chunks} chunks / ${evidence.vectors} vectors)`,
          );
        } catch (err) {
          log.warn(`[wiki] failed to restore ${row.wiki_id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      log.warn(`[wiki] restore scan failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  })();

  // ── AutoSync Scheduler: 定时拉取 git 仓库并更新 codegraph / 外部 wiki ──
  const autoSyncConfig = resolveAutoSyncConfig();
  const autoSyncScheduler = new AutoSyncScheduler({
    store,
    cgService,
    config: autoSyncConfig,
    // wiki 同步**跟随全局开关**，无 per-wiki 开关：
    // 只要 KNOWLEDGE_AUTO_SYNC_ENABLED 开启，所有「存过凭据的 wiki」
    // （= 外部来源，§4.2 用凭据行存在性判定）都会参与定时同步。
    // 未注入时（如测试）wiki 目标跳过，code-graph 行为不变。
    wikiImporter:
      config.wikiImporter ??
      createWikiImporter({
        registry: wikiSourceRegistry,
        wikiService,
        store,
      }),
    credentialStore,
    resolveRemoteHead,
  });
  autoSyncScheduler.start();

  return {
    wikiService, cgService, wikiMgr, store, instancePool,
    llmBindingStore, resolveLlm, autoSyncScheduler, autoSyncConfig, credentialStore,
    codeSourceRegistry, wikiSourceRegistry, sshKeyStore,
  };
}
