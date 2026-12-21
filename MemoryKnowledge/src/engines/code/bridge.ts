/**
 * CodeGraph Bridge — 封装 @colbymchenry/codegraph 的核心 API。
 *
 * 将 CodeGraph 实例 + ToolHandler 包装为简洁的调用接口，
 * 上层 API 只需调 bridge 方法即可，不直接依赖 codegraph 内部结构。
 */

import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "url";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { createLogger } from "../../logger.js";
import { buildOrSyncIndex } from "./index-builder.js";
import { expectedCodeGraphSchemaVersion, inspectIndexHealth, type IndexHealth } from "./index-state.js";

const log = createLogger("bridge");

let _codegraphModule: any = null;
let _toolsModule: any = null;

/**
 * 解析 ToolHandler 所在的 mcp/tools 模块路径。
 *
 * npm 主包的入口是 npm-sdk.js，它在运行时 require 平台包
 * （如 @colbymchenry/codegraph-linux-x64）的 lib/dist/index.js。
 * mcp/tools.js 在平台包的 lib/dist/mcp/ 下。必须从 npm 主包的路径解析：
 * pnpm 的 strict 隔离不会把主包的 optional dependency 暴露给 KS 根目录。
 */
export function resolveToolsPath(): string {
  const appRequire = createRequire(import.meta.url);
  const platform = `${process.platform}-${process.arch}`;
  const toolsSpecifier = `@colbymchenry/codegraph-${platform}/lib/dist/mcp/tools.js`;
  try {
    const codegraphEntry = appRequire.resolve("@colbymchenry/codegraph");
    const codegraphRequire = createRequire(codegraphEntry);
    return codegraphRequire.resolve(toolsSpecifier);
  } catch {
    throw new Error(
      `codegraph: platform package @colbymchenry/codegraph-${platform} not installed or missing mcp/tools.js. ` +
      `Run: pnpm add @colbymchenry/codegraph`,
    );
  }
}

async function loadModules() {
  if (_codegraphModule) {
    return extractExports();
  }

  const toolsPath = resolveToolsPath();
  log.info("Loading codegraph from npm package");
  _codegraphModule = await import("@colbymchenry/codegraph");
  _toolsModule = await import(pathToFileURL(toolsPath).href);
  log.info("Loaded codegraph from npm package", {
    indexKeys: Object.keys(_codegraphModule),
    toolsKeys: Object.keys(_toolsModule),
  });
  return extractExports();
}

/**
 * CJS 包在 ESM 下 `import()` 会被包成 `{ default: module.exports }`；
 * CJS 模式（tsx）下 `import()` 被转成 `require()`，返回的是展开对象。
 * 这里统一展开，两种模式都能正确取到导出。
 */
function unwrapCjs<T>(mod: T): T {
  const m = mod as unknown as { default?: unknown };
  return m && typeof m === "object" && m.default && typeof m.default === "object"
    ? (m.default as T)
    : mod;
}

function extractExports() {
  const cg = unwrapCjs(_codegraphModule);
  const tools = unwrapCjs(_toolsModule);
  return {
    CodeGraph: cg.CodeGraph,
    ToolHandler: tools.ToolHandler,
    isInitialized: cg.isInitialized,
    getCodeGraphDir: cg.getCodeGraphDir,
  };
}

// ── 建图 worker 池 ────────────────────────────────────────────────────────
// 全量索引（解析 / 编排 / SQLite 存储）同步烧 CPU，跑在 KS 主线程上会把 HTTP
// 事件循环饿死（wiki / code-graph 页面超时）。每个建图任务派发到一次性 worker
// 线程，主线程只做建完后的 openIndex 与查询。并发默认 2，
// KNOWLEDGE_CODEGRAPH_BUILD_WORKERS 可调（1~8）。
const BUILD_CONCURRENCY = (() => {
  const raw = parseInt(process.env.KNOWLEDGE_CODEGRAPH_BUILD_WORKERS ?? "", 10);
  return Number.isInteger(raw) && raw > 0 ? Math.min(raw, 8) : 2;
})();
let buildSlots = BUILD_CONCURRENCY;
const buildSlotWaiters: Array<() => void> = [];
async function acquireBuildSlot(): Promise<void> {
  if (buildSlots > 0) {
    buildSlots--;
    return;
  }
  await new Promise<void>((resolve) => buildSlotWaiters.push(resolve));
  buildSlots--;
}
function releaseBuildSlot(): void {
  buildSlots++;
  buildSlotWaiters.shift()?.();
}
function resolveBuildWorkerFile(): string | null {
  const candidate = fileURLToPath(new URL("./codegraph-build-worker.mjs", import.meta.url));
  return existsSync(candidate) ? candidate : null;
}
async function runBuildInWorker(
  workerFile: string,
  projectPath: string,
  opts?: IndexProjectOptions,
): Promise<void> {
  await acquireBuildSlot();
  const started = Date.now();
  try {
    await new Promise<void>((resolve, reject) => {
      const w = new Worker(workerFile, {
        workerData: { projectPath, forceFull: opts?.forceFull === true },
      });
      w.once("message", (m: { ok?: boolean; error?: string }) => {
        if (m?.ok) resolve();
        else reject(new Error(m?.error || "codegraph build worker failed"));
      });
      w.once("error", reject);
      w.once("exit", (code: number) => reject(new Error(`codegraph build worker exited ${code}`)));
    });
    log.info("build worker done", { projectPath, ms: Date.now() - started });
  } finally {
    releaseBuildSlot();
  }
}
export interface CodeGraphInstance {
  cg: any;
  handler: any;
  projectRoot: string;
}

/**
 * 打开一个已存在的 codegraph 索引。
 */
export async function openIndex(projectPath: string): Promise<CodeGraphInstance> {
  log.info("openIndex", { projectPath });
  const { CodeGraph, ToolHandler } = await loadModules();
  const cg = await CodeGraph.open(projectPath);
  const stats = cg.getStats();
  log.info("openIndex complete", { projectPath, stats });
  const handler = new ToolHandler(cg);
  // 告诉 ToolHandler 项目根在哪，避免它拿进程 cwd 做 worktree 检测导致误报
  if (typeof handler.setDefaultProjectHint === "function") {
    handler.setDefaultProjectHint(projectPath);
  }
  return { cg, handler, projectRoot: projectPath };
}

export interface IndexProjectOptions {
  /**
   * 显式强制全量重建：删除旧索引目录后 CodeGraph.init + indexAll。
   * 不传时默认增量：已有有效索引走 open + cg.sync()；缺失/损坏/schema 不符才全量。
   */
  forceFull?: boolean;
}

/**
 * 对一个项目目录建图 / 更新索引（已有有效索引时增量 sync）。
 */
export async function indexProject(
  projectPath: string,
  opts?: IndexProjectOptions,
): Promise<CodeGraphInstance> {
  log.info("indexProject start", { projectPath, forceFull: opts?.forceFull === true });
  const workerFile = resolveBuildWorkerFile();
  if (workerFile) {
    await runBuildInWorker(workerFile, projectPath, opts);
  } else {
    log.warn("build worker entry missing, building on main thread (will block HTTP)", { projectPath });
    await buildIndexInline(projectPath, opts);
  }
  // 建图在 worker 里 close 落盘后，主线程重开（廉价）供查询 / 增量 sync 使用
  const instance = await openIndex(projectPath);
  log.info("indexProject complete", { projectPath, stats: getStats(instance) });
  return instance;
}

/**
 * 检查目录当前索引健康状况（供 worker 层决定增量 or 全量 / 回退）。
 */
export async function checkIndexHealth(projectPath: string): Promise<IndexHealth> {
  const { isInitialized, getCodeGraphDir } = await loadModules();
  return inspectIndexHealth(projectPath, {
    isInitialized,
    getCodeGraphDir,
    expectedSchemaVersion: expectedCodeGraphSchemaVersion(),
  });
}

/**
 * 主线程兜底建图（worker 入口缺失时，如 tsx dev / vitest）。
 * 与 build-worker.ts 共用 buildOrSyncIndex，判据完全一致。
 */
async function buildIndexInline(
  projectPath: string,
  opts?: IndexProjectOptions,
): Promise<void> {
  const { CodeGraph, isInitialized, getCodeGraphDir } = await loadModules();
  const result = await buildOrSyncIndex(projectPath, {
    CodeGraph,
    isInitialized,
    getCodeGraphDir,
    forceFull: opts?.forceFull === true,
  });
  log.info("inline index complete", { projectPath, mode: result.mode });
}

/**
 * 增量同步（只处理变化的文件）。
 */
export async function syncIndex(instance: CodeGraphInstance): Promise<{ changed: number }> {
  log.info("syncIndex start", { projectRoot: instance.projectRoot });
  const result = await instance.cg.sync();
  const changed = result?.filesChanged ?? 0;
  log.info("syncIndex complete", { changed });
  return { changed };
}

/**
 * 执行 codegraph MCP 工具（复用 ToolHandler 的格式化输出）。
 */
export async function executeTool(
  instance: CodeGraphInstance,
  toolName: string,
  params: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
  log.info("executeTool", { toolName, params, projectRoot: instance.projectRoot });

  // 检查 handler 实例状态
  log.debug("handler state", {
    handlerType: typeof instance.handler,
    handlerKeys: Object.keys(instance.handler),
    hasExecute: typeof instance.handler.execute === "function",
  });

  const result = await instance.handler.execute(toolName, params);

  log.debug("executeTool raw result", {
    toolName,
    resultKeys: Object.keys(result || {}),
    contentLength: result?.content?.length,
    content0: result?.content?.[0],
    isError: result?.isError,
  });

  const text = result.content?.[0]?.text ?? "";
  const isError = result.isError ?? false;

  log.info("executeTool response", { toolName, isError, textLength: text.length, textPreview: text.slice(0, 200) });
  return { text, isError };
}

/**
 * 获取索引统计信息。
 */
export function getStats(instance: CodeGraphInstance) {
  const stats = instance.cg.getStats();
  log.debug("getStats", { stats });
  return stats;
}

/**
 * 关闭索引（释放 SQLite 连接）。
 */
export function closeIndex(instance: CodeGraphInstance): void {
  log.info("closeIndex", { projectRoot: instance.projectRoot });
  try {
    instance.cg.close?.();
  } catch {
    // best-effort
  }
}
