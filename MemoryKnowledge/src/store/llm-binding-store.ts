/**
 * LlmBindingStore — per-instance (service_id) LLM routing binding.
 *
 * Decoupled from IKnowledgeStore: a single small table keyed by service_id that
 * tells wiki ingest/summary which LLM endpoint to use for that instance.
 *   - mode='proxy' → route through context_proxy with a dedicated knowledge-service
 *     user_key so LLM usage is billed per instance.
 *   - mode='byo'   → user-supplied OpenAI-compatible endpoint.
 *
 * No binding (or disabled/incomplete) → behaviour depends on the global LLM_MODE:
 *   - LLM_MODE=custom → fall back to the global LLM_* (direct BYO) config.
 *   - LLM_MODE=proxy (default) → NO silent direct fallback; an "unconfigured"
 *     config is returned so wiki ingest fails loudly (forces the proxy binding
 *     chain to actually be verified instead of masking bugs).
 *
 * Model is NOT stored per-instance — it always comes from the global `LLM_MODEL`
 * env (single source of truth, see resolveLlmConfig).
 */

import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  chmodSync,
  unlinkSync,
  openSync,
  closeSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { llmBinding } from "../db/schema.js";
import type { LlmConfig } from "../config.js";
import { createLogger } from "../logger.js";

const log = createLogger("llm-binding-store");
const SIDECAR_WRITE_RETRIES = 3;
const SIDECAR_LOCK_TIMEOUT_MS = 2_000;
const SIDECAR_LOCK_STALE_MS = 10_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Serialize sidecar read-modify-write across processes via an exclusive lock file. */
function withSidecarLock(path: string, fn: () => void): void {
  const lockPath = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  const startedAt = Date.now();
  let acquired = false;
  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      acquired = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > SIDECAR_LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        /* lock vanished or unreadable */
      }
      if (Date.now() - startedAt >= SIDECAR_LOCK_TIMEOUT_MS) {
        throw new Error(`timed out waiting for llm binding sidecar lock: ${lockPath}`);
      }
      sleepSync(10);
    }
  }
  try {
    fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      /* lock already gone */
    }
  }
}

export type LlmBindingMode = "proxy" | "byo";

export interface LlmBindingRow {
  service_id: string;
  mode: LlmBindingMode;
  proxy_base_url: string | null;
  api_key: string | null;
  base_url: string | null;
  /** Optional per-instance embedding endpoint (OpenAI-compatible /embeddings). */
  embedding_base_url: string | null;
  embedding_api_key: string | null;
  embedding_model: string | null;
  embedding_dimensions: number | null;
  /** Optional per-instance rerank endpoint stored in a JSON sidecar (no schema migration). */
  rerank_base_url?: string | null;
  rerank_api_key?: string | null;
  rerank_model?: string | null;
  rerank_enabled?: boolean;
  enabled: boolean;
  updated_at: string;
}

/** Upsert payload (service_id comes from the header, not the body).
 *  `api_key: undefined` 表示保留原值（用于只更新 proxy_base_url 的场景）；
 *  `api_key: null` 表示清空；`api_key: "xxx"` 表示更新。 */
export interface LlmBindingInput {
  mode: LlmBindingMode;
  proxy_base_url?: string | null;
  api_key?: string | null;
  base_url?: string | null;
  /** `undefined` = keep existing; `null` = clear; string = set. */
  embedding_base_url?: string | null;
  embedding_api_key?: string | null;
  embedding_model?: string | null;
  embedding_dimensions?: number | null;
  /** Rerank sidecar fields: undefined = keep, null = clear, string = set. */
  rerank_base_url?: string | null;
  rerank_api_key?: string | null;
  rerank_model?: string | null;
  rerank_enabled?: boolean;
  enabled?: boolean;
}

/** Read-side status (never exposes api_key). */
export interface LlmBindingStatus {
  bound: boolean;
  mode: LlmBindingMode | null;
  enabled: boolean;
  /** True when this binding supplies an embedding endpoint. */
  embedding_configured?: boolean;
  /** True when this binding supplies a rerank endpoint (sidecar). */
  rerank_configured?: boolean;
}

export interface ILlmBindingStore {
  get(serviceId: string): LlmBindingRow | null;
  listAll(): LlmBindingRow[];
  upsert(serviceId: string, input: LlmBindingInput): LlmBindingRow;
  status(serviceId: string): LlmBindingStatus;
}

interface RerankSidecarEntry {
  rerank_base_url?: string | null;
  rerank_api_key?: string | null;
  rerank_model?: string | null;
  rerank_enabled?: boolean;
}

export interface LlmBindingStoreOptions {
  /** JSON sidecar path for rerank profile (avoids DB schema migration). */
  rerankSidecarPath?: string;
}

export function createLlmBindingStore(db: Db, opts?: LlmBindingStoreOptions): ILlmBindingStore {
  const sidecarPath = opts?.rerankSidecarPath;
  let memorySidecar: Record<string, RerankSidecarEntry> = {};
  let sidecarDirty = false;
  const readSidecar = (): Record<string, RerankSidecarEntry> => {
    if (!sidecarPath) return memorySidecar;
    try {
      const parsed = JSON.parse(readFileSync(sidecarPath, "utf-8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const disk = parsed as Record<string, RerankSidecarEntry>;
        // Only overlay in-memory entries after a failed write; otherwise disk
        // is the source of truth (so concurrent/external updates are not
        // shadowed by a stale in-process cache).
        return sidecarDirty ? { ...disk, ...memorySidecar } : disk;
      }
    } catch {
      /* missing/corrupt sidecar → fall back to in-memory */
    }
    return memorySidecar;
  };
  const writeSidecar = (all: Record<string, RerankSidecarEntry>): void => {
    memorySidecar = all;
    if (!sidecarPath) return;
    let lastError: unknown;
    for (let attempt = 1; attempt <= SIDECAR_WRITE_RETRIES; attempt++) {
      const tmp = `${sidecarPath}.${process.pid}.${Date.now()}.${Math.floor(Math.random() * 1e9)}.tmp`;
      try {
        mkdirSync(dirname(sidecarPath), { recursive: true });
        // 0600 + temp-file rename: secrets stay private and concurrent readers
        // never observe a partially written JSON file.
        writeFileSync(tmp, JSON.stringify(all, null, 2), { encoding: "utf-8", mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, sidecarPath);
        sidecarDirty = false;
        return;
      } catch (err) {
        lastError = err;
        try {
          unlinkSync(tmp);
        } catch {
          /* temp file may not exist */
        }
        if (attempt < SIDECAR_WRITE_RETRIES) sleepSync(5 * attempt);
      }
    }
    // Keep the in-memory copy readable, but report the failure instead of
    // pretending persistence succeeded.
    sidecarDirty = true;
    log.error("llm binding rerank sidecar write failed", {
      path: sidecarPath,
      error: String(lastError),
    });
    throw new Error(`failed to persist llm binding sidecar ${sidecarPath}: ${String(lastError)}`, {
      cause: lastError,
    });
  };
  const mergeSidecar = (row: LlmBindingRow, all: Record<string, RerankSidecarEntry>): LlmBindingRow => {
    const sc = all[row.service_id];
    if (!sc) return row;
    return {
      ...row,
      rerank_base_url: sc.rerank_base_url ?? null,
      rerank_api_key: sc.rerank_api_key ?? null,
      rerank_model: sc.rerank_model ?? null,
      rerank_enabled: sc.rerank_enabled !== false,
    };
  };
  return {
    get(serviceId: string): LlmBindingRow | null {
      const rows = db.select().from(llmBinding).where(eq(llmBinding.serviceId, serviceId)).all();
      const row = rows[0];
      if (!row) return null;
      return mergeSidecar(toRow(row), readSidecar());
    },

    listAll(): LlmBindingRow[] {
      const rows = db.select().from(llmBinding).all();
      const sidecar = readSidecar();
      return rows.map((r) => mergeSidecar(toRow(r), sidecar));
    },

    upsert(serviceId: string, input: LlmBindingInput): LlmBindingRow {
      const now = new Date().toISOString();
      const existing = this.get(serviceId);
      // api_key: undefined → 保留原值（仅 upsert 已存在记录时）；null → 清空；string → 更新
      const apiKey = input.api_key !== undefined ? input.api_key : (existing?.api_key ?? null);
      // Embedding api_key follows the same undefined=keep / null=clear semantics.
      const embeddingBaseUrl =
        input.embedding_base_url !== undefined
          ? input.embedding_base_url
          : (existing?.embedding_base_url ?? null);
      const embeddingApiKey =
        input.embedding_api_key !== undefined
          ? input.embedding_api_key
          : (existing?.embedding_api_key ?? null);
      const embeddingModel =
        input.embedding_model !== undefined
          ? input.embedding_model
          : (existing?.embedding_model ?? null);
      const embeddingDimensions =
        input.embedding_dimensions !== undefined
          ? input.embedding_dimensions
          : (existing?.embedding_dimensions ?? null);
      const values = {
        serviceId,
        mode: input.mode,
        proxyBaseUrl: input.proxy_base_url ?? null,
        apiKey,
        baseUrl: input.base_url ?? null,
        embeddingBaseUrl,
        embeddingApiKey,
        embeddingModel,
        embeddingDimensions,
        enabled: input.enabled === false ? 0 : 1,
        updatedAt: now,
      };
      const hasRerankInput =
        input.rerank_base_url !== undefined ||
        input.rerank_api_key !== undefined ||
        input.rerank_model !== undefined ||
        input.rerank_enabled !== undefined;
      const applyUpsert = (): void => {
        let pendingSidecar: { all: Record<string, RerankSidecarEntry>; entry: RerankSidecarEntry } | null = null;
        if (hasRerankInput) {
          // Re-read inside the lock so concurrent writers' entries for other
          // services are preserved and merge semantics use the latest sidecar.
          const all = readSidecar();
          const current = all[serviceId] ?? {};
          const normStr = (v: string | null | undefined): string | null =>
            v === undefined || v === null || v.trim() === "" ? null : v;
          const prevBaseUrl = normStr(current.rerank_base_url);
          const nextBaseUrl =
            input.rerank_base_url !== undefined ? normStr(input.rerank_base_url) : prevBaseUrl;
          const baseUrlChanged = nextBaseUrl !== prevBaseUrl;
          let nextKey: string | null;
          if (input.rerank_api_key !== undefined) {
            // Explicit null/empty clears the key.
            nextKey = normStr(input.rerank_api_key);
          } else if (baseUrlChanged || nextBaseUrl === null) {
            // Never reuse the old endpoint's key for a different endpoint; the
            // caller must explicitly provide a key when changing base_url.
            nextKey = null;
          } else {
            nextKey = normStr(current.rerank_api_key);
          }
          const sc: RerankSidecarEntry = {
            rerank_base_url: nextBaseUrl,
            rerank_api_key: nextKey,
            rerank_model:
              input.rerank_model !== undefined
                ? normStr(input.rerank_model)
                : normStr(current.rerank_model),
            rerank_enabled: input.rerank_enabled !== undefined ? input.rerank_enabled : current.rerank_enabled,
          };
          all[serviceId] = sc;
          pendingSidecar = { all, entry: sc };
        }
        db.insert(llmBinding)
          .values(values)
          .onConflictDoUpdate({
            target: llmBinding.serviceId,
            set: {
              mode: values.mode,
              proxyBaseUrl: values.proxyBaseUrl,
              apiKey: values.apiKey,
              baseUrl: values.baseUrl,
              embeddingBaseUrl: values.embeddingBaseUrl,
              embeddingApiKey: values.embeddingApiKey,
              embeddingModel: values.embeddingModel,
              embeddingDimensions: values.embeddingDimensions,
              enabled: values.enabled,
              updatedAt: values.updatedAt,
            },
          })
          .run();
        // Write sidecar only after the DB row commits so a DB failure leaves no
        // orphan sidecar entry.
        if (pendingSidecar) writeSidecar(pendingSidecar.all);
      };
      if (sidecarPath && hasRerankInput) {
        withSidecarLock(sidecarPath, applyUpsert);
      } else {
        applyUpsert();
      }
      return this.get(serviceId)!;
    },

    status(serviceId: string): LlmBindingStatus {
      const row = this.get(serviceId);
      if (!row) return { bound: false, mode: null, enabled: false };
      return {
        bound: true,
        mode: row.mode,
        enabled: row.enabled,
        embedding_configured: !!(row.embedding_base_url && row.embedding_model),
        rerank_configured: !!(row.rerank_base_url && row.rerank_model),
      };
    },
  };
}

function toRow(r: typeof llmBinding.$inferSelect): LlmBindingRow {
  return {
    service_id: r.serviceId,
    mode: (r.mode === "byo" ? "byo" : "proxy") as LlmBindingMode,
    proxy_base_url: r.proxyBaseUrl ?? null,
    api_key: r.apiKey ?? null,
    base_url: r.baseUrl ?? null,
    embedding_base_url: r.embeddingBaseUrl ?? null,
    embedding_api_key: r.embeddingApiKey ?? null,
    embedding_model: r.embeddingModel ?? null,
    embedding_dimensions: r.embeddingDimensions ?? null,
    enabled: r.enabled !== 0,
    updated_at: r.updatedAt,
  };
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * Pure resolver: turn a binding (or its absence) into an effective LlmConfig.
 * maxTokens/timeoutMs/provider/mode always inherit from the fallback; the binding
 * only overrides endpoint/key.
 *
 * Model always comes from `fallback.model` (= global `LLM_MODEL` env) — no
 * per-instance model storage, single source of truth.
 *
 * proxy mode → baseUrl = {proxy_base_url}/proxy/{service_id}/v1 (so context_proxy
 * uses service_id as x-tdai-service-id for auth/verify + per-instance billing).
 *
 * When there is no usable binding, the global default is decided by fallback.mode:
 *   - 'custom' → return the global config as-is (direct BYO).
 *   - 'proxy'  → return the global config with baseUrl/apiKey blanked, so
 *     createLlmClient throws instead of silently calling a direct endpoint.
 */
export function resolveLlmConfig(
  serviceId: string,
  binding: LlmBindingRow | null,
  fallback: LlmConfig,
): LlmConfig {
  // Embedding is deployment-level by default. If a binding overrides the
  // embedding base URL, the whole embedding profile belongs to that binding:
  // its api_key is used as-is (missing → no Authorization header, i.e. degrade)
  // and model/dimensions never borrow from the global env. This prevents an
  // instance-scoped endpoint from ever receiving the deployment's global key.
  // Only when the binding does NOT override the base URL do we fall back to the
  // global LLM_EMBEDDING_* profile.
  const embedding = (b: LlmBindingRow | null): Pick<
    LlmConfig,
    "embeddingBaseUrl" | "embeddingApiKey" | "embeddingModel" | "embeddingDimensions" | "embeddingTimeoutMs" | "embeddingMaxInputChars" | "embeddingBatchSize" | "entityVectorEnrich"
  > => {
    if (b?.embedding_base_url) {
      return {
        embeddingBaseUrl: b.embedding_base_url,
        embeddingApiKey: b.embedding_api_key ?? "",
        embeddingModel: b.embedding_model ?? "",
        embeddingDimensions: b.embedding_dimensions ?? undefined,
        // Timeout is a deployment-level knob (no per-binding column); keep it
        // even when the endpoint/key/model are instance-scoped.
        embeddingTimeoutMs: fallback.embeddingTimeoutMs,
        embeddingMaxInputChars: fallback.embeddingMaxInputChars,
        embeddingBatchSize: fallback.embeddingBatchSize,
        entityVectorEnrich: fallback.entityVectorEnrich,
      };
    }
    return {
      embeddingBaseUrl: fallback.embeddingBaseUrl,
      embeddingApiKey: fallback.embeddingApiKey,
      embeddingModel: fallback.embeddingModel,
      embeddingDimensions: fallback.embeddingDimensions,
      embeddingTimeoutMs: fallback.embeddingTimeoutMs,
      embeddingMaxInputChars: fallback.embeddingMaxInputChars,
      embeddingBatchSize: fallback.embeddingBatchSize,
      entityVectorEnrich: fallback.entityVectorEnrich,
    };
  };

  // Rerank uses the same isolation rule as embedding: if the binding
  // overrides the rerank endpoint, only its own key/model are used (missing
  // key → none, never the deployment global rerank key).
  const rerank = (b: LlmBindingRow | null): Pick<
    LlmConfig,
    | "rerankEnabled"
    | "rerankMode"
    | "rerankBaseUrl"
    | "rerankApiKey"
    | "rerankModel"
    | "rerankTimeoutMs"
    | "rerankTopN"
    | "rerankMaxOutputTokens"
    | "rerankFusion"
    | "rerankBaseWeight"
    | "rerankLlmWeight"
    | "rerankHybridSafe"
    | "rerankHybridGateScore"
  > => {
    if (b?.rerank_base_url) {
      return {
        rerankEnabled: b.rerank_enabled !== false,
        rerankMode: fallback.rerankMode,
        rerankBaseUrl: b.rerank_base_url,
        rerankApiKey: b.rerank_api_key ?? "",
        rerankModel: b.rerank_model ?? "",
        rerankTimeoutMs: fallback.rerankTimeoutMs,
        rerankTopN: fallback.rerankTopN,
        rerankMaxOutputTokens: fallback.rerankMaxOutputTokens,
        rerankFusion: fallback.rerankFusion,
        rerankBaseWeight: fallback.rerankBaseWeight,
        rerankLlmWeight: fallback.rerankLlmWeight,
        rerankHybridSafe: fallback.rerankHybridSafe,
        rerankHybridGateScore: fallback.rerankHybridGateScore,
      };
    }
    return {
      rerankEnabled: fallback.rerankEnabled,
      rerankMode: fallback.rerankMode,
      rerankBaseUrl: fallback.rerankBaseUrl,
      rerankApiKey: fallback.rerankApiKey,
      rerankModel: fallback.rerankModel,
      rerankTimeoutMs: fallback.rerankTimeoutMs,
      rerankTopN: fallback.rerankTopN,
      rerankMaxOutputTokens: fallback.rerankMaxOutputTokens,
      rerankFusion: fallback.rerankFusion,
      rerankBaseWeight: fallback.rerankBaseWeight,
      rerankLlmWeight: fallback.rerankLlmWeight,
      rerankHybridSafe: fallback.rerankHybridSafe,
      rerankHybridGateScore: fallback.rerankHybridGateScore,
    };
  };

  // Rewrite settings are deployment-level chat-LLM options; keep them
  // when a per-instance binding supplies proxy/BYO chat credentials.
  const rewrite = (): Pick<
    LlmConfig,
    | "rewriteEnabled"
    | "rewriteMode"
    | "rewriteKeywordsSource"
    | "rewriteTimeoutMs"
    | "rewriteMaxKeywords"
    | "rewriteMaxOutputTokens"
    | "rewriteWeightedFusion"
    | "rewriteKeywordTailReplace"
    | "rewriteKeywordFusion"
    | "rewriteKeywordGateScore"
    | "rewriteBaseWeight"
    | "rewriteKeywordWeight"
    | "rewriteProtectTop1"
    | "hybridKeywordsFusion"
    | "hybridKeywordsWeight"
    | "hybridKeywordsCandidates"
    | "entityPprRerank"
    | "entityPprRerankCandidates"
    | "entityPprSeedWeight"
    | "entityPprVectorSeedWeight"
    | "entityPprSeedDecay"
    | "entityPprSeedFloor"
    | "entityPprPageScale"
    | "entityPprEntityScale"
    | "entityPprSeedTopK"
    | "entityPprStructuralFilter"
    | "entityPprDepth1Boost"
    | "entityPprPageSeedWeight"
    | "entityPprBm25Seeds"
  > => ({
    rewriteEnabled: fallback.rewriteEnabled,
    rewriteMode: fallback.rewriteMode,
    rewriteKeywordsSource: fallback.rewriteKeywordsSource,
    rewriteTimeoutMs: fallback.rewriteTimeoutMs,
    rewriteMaxKeywords: fallback.rewriteMaxKeywords,
    rewriteMaxOutputTokens: fallback.rewriteMaxOutputTokens,
    rewriteWeightedFusion: fallback.rewriteWeightedFusion,
    rewriteKeywordTailReplace: fallback.rewriteKeywordTailReplace,
    rewriteKeywordFusion: fallback.rewriteKeywordFusion,
    rewriteKeywordGateScore: fallback.rewriteKeywordGateScore,
    rewriteBaseWeight: fallback.rewriteBaseWeight,
    rewriteKeywordWeight: fallback.rewriteKeywordWeight,
    rewriteProtectTop1: fallback.rewriteProtectTop1,
    hybridKeywordsFusion: fallback.hybridKeywordsFusion,
    hybridKeywordsWeight: fallback.hybridKeywordsWeight,
    hybridKeywordsCandidates: fallback.hybridKeywordsCandidates,
    entityPprRerank: fallback.entityPprRerank,
    entityPprRerankCandidates: fallback.entityPprRerankCandidates,
    entityPprSeedWeight: fallback.entityPprSeedWeight,
    entityPprVectorSeedWeight: fallback.entityPprVectorSeedWeight,
    entityPprSeedDecay: fallback.entityPprSeedDecay,
    entityPprSeedFloor: fallback.entityPprSeedFloor,
    entityPprPageScale: fallback.entityPprPageScale,
    entityPprEntityScale: fallback.entityPprEntityScale,
    entityPprSeedTopK: fallback.entityPprSeedTopK,
    entityPprStructuralFilter: fallback.entityPprStructuralFilter,
    entityPprDepth1Boost: fallback.entityPprDepth1Boost,
    entityPprPageSeedWeight: fallback.entityPprPageSeedWeight,
    entityPprBm25Seeds: fallback.entityPprBm25Seeds,
  });

  // Global default when no per-instance binding is usable.
  const globalDefault = (): LlmConfig => {
    const base: LlmConfig =
      fallback.mode === "custom" ? fallback : { ...fallback, baseUrl: "", apiKey: "" };
    return { ...base, ...rerank(null) };
  };

  if (!binding || !binding.enabled) return globalDefault();

  if (binding.mode === "proxy") {
    if (!binding.proxy_base_url || !binding.api_key) return globalDefault();
    return {
      mode: fallback.mode,
      protocol: fallback.protocol,
      provider: fallback.provider,
      apiKey: binding.api_key,
      model: fallback.model,
      baseUrl: `${trimTrailingSlash(binding.proxy_base_url)}/proxy/${serviceId}/v1`,
      maxTokens: fallback.maxTokens,
      timeoutMs: fallback.timeoutMs,
      stream: fallback.stream,
      ...embedding(binding),
      ...rerank(binding),
      ...rewrite(),
    };
  }

  // byo
  if (!binding.base_url || !binding.api_key) return globalDefault();
  return {
    mode: fallback.mode,
    protocol: fallback.protocol,
    provider: fallback.provider,
    apiKey: binding.api_key,
    model: fallback.model,
    baseUrl: binding.base_url,
    maxTokens: fallback.maxTokens,
    timeoutMs: fallback.timeoutMs,
    stream: fallback.stream,
    ...embedding(binding),
    ...rerank(binding),
    ...rewrite(),
  };
}
