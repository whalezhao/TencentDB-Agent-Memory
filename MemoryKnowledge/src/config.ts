/**
 * Service configuration — environment variables + config loading.
 *
 * .env is auto-loaded via dotenv on import of this module.
 * All config is loaded from env vars with sensible defaults.
 * LLM config can also be passed explicitly to createKnowledgeModule.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import 'dotenv/config';

/** Expand leading ~/ to the user's home directory. */
function expandHome(filepath: string): string {
  if (filepath.startsWith("~/")) {
    return `${homedir()}${filepath.slice(1)}`;
  }
  return filepath;
}

export interface LlmConfig {
  /**
   * Global default routing when NO per-instance llm_binding exists:
   *   - 'proxy' (default): wiki ingest must go through context_proxy via a
   *     TMC-pushed binding. No silent direct fallback — if a binding is missing,
   *     ingest fails loudly (see resolveLlmConfig / createLlmClient).
   *   - 'custom': use the global baseUrl/apiKey below to call an OpenAI-compatible
   *     endpoint directly (BYO).
   * Per-instance bindings always override this default.
   */
  mode: "proxy" | "custom";
  /** LLM 协议：openai 走 /chat/completions，anthropic 走 /messages。默认 openai（向后兼容）。 */
  protocol: "openai" | "anthropic";
  provider: string;
  apiKey: string;
  model: string;
  baseUrl: string;
  maxTokens: number;
  /** LLM request timeout in ms. Defaults to 1200000 (20min) — reasoning 模型需要更长时间。 */
  timeoutMs: number;
  /**
   * 是否用流式请求(streamText)调用上游。默认 false(非流式)。
   * 个别只接受流式请求的兼容上游需置 true。per-instance binding 不覆盖此字段(部署级开关)。
   */
  stream?: boolean;
  /**
   * 可选 embedding（OpenAI 兼容 `POST {baseUrl}/embeddings`）。
   * 三者（baseUrl/model，apiKey 可选）任一缺失即视为未配置，检索静默降级为纯 BM25。
   * per-instance llm_binding 可覆盖 baseUrl/apiKey/model/dimensions。
   */
  embeddingBaseUrl?: string;
  embeddingApiKey?: string;
  embeddingModel?: string;
  embeddingDimensions?: number;
  embeddingTimeoutMs?: number;
  /**
   * Per-input character cap before calling /embeddings (default 2000).
   * Evidence keeps the full chunk; only the embedding input is truncated so
   * small-context local models (e.g. n_ctx=3072) do not reject 12k-char chunks.
   */
  embeddingMaxInputChars?: number;
  /** Texts per /embeddings request (default 16). Reduce for small-context local servers. */
  embeddingBatchSize?: number;
  /** Per-query embedding budget (ms); timeout falls back to BM25 for that query. */
  embeddingQueryTimeoutMs?: number;
  /** Enrich entity/triple vector text with page titles and relations (env LLM_ENTITY_VECTOR_ENRICH, default true). */
  entityVectorEnrich?: boolean;
  /** Optional rerank (endpoint or listwise). Enabled by default; degrades gracefully when unreachable/unconfigured. */
  rerankEnabled?: boolean;
  /** listwise (default, chat LLM) | endpoint (OpenAI-compatible `POST {baseUrl}/rerank`, still opt-in). */
  rerankMode?: "endpoint" | "listwise";
  rerankBaseUrl?: string;
  rerankApiKey?: string;
  rerankModel?: string;
  rerankTimeoutMs?: number;
  rerankTopN?: number;
  /** Listwise rerank max output tokens (env LLM_RERANK_MAX_OUTPUT_TOKENS, default 4096). */
  rerankMaxOutputTokens?: number;
  /** Listwise fusion mode: full (default, full rerank adoption) | rrf (weighted RRF). */
  rerankFusion?: "rrf" | "full";
  /** RRF weight for original retrieval rank (default 1). */
  rerankBaseWeight?: number;
  /** RRF weight for LLM rank (default 1). */
  rerankLlmWeight?: number;
  /** Optional LLM query rewrite / keyword expansion (enabled by default; degrades when chat LLM is unavailable). */
  rewriteEnabled?: boolean;
  /** keyword (legacy, default) | hyde | multiquery. */
  rewriteMode?: "keywords" | "hyde" | "multiquery";
  /** Keywords mode source: deterministic (default, no LLM call) or llm (legacy). */
  rewriteKeywordsSource?: "llm" | "deterministic";
  rewriteTimeoutMs?: number;
  rewriteMaxKeywords?: number;
  /** HyDE/multiquery output token budget (env LLM_REWRITE_MAX_OUTPUT_TOKENS, default 4096). */
  rewriteMaxOutputTokens?: number;
  /** Experimental weighted RRF over keyword expansion lists (env LLM_REWRITE_WEIGHTED_FUSION, default false). */
  rewriteWeightedFusion?: boolean;
  /** Safe keyword gate: first keyword top1 outside baseline top5 replaces rank 5 (env LLM_REWRITE_KEYWORD_TAIL, default false). */
  rewriteKeywordTailReplace?: boolean;
  /** Query-level keyword fusion gate (env LLM_REWRITE_KEYWORD_FUSION, default true). */
  rewriteKeywordFusion?: boolean;
  /** Baseline BM25 top1 score below which keyword fusion activates (env LLM_REWRITE_KEYWORD_GATE_SCORE, default 11). */
  rewriteKeywordGateScore?: number;
  /** Weight of the original BM25 ranking in keyword fusion RRF (env LLM_REWRITE_BASE_WEIGHT, default 2). */
  rewriteBaseWeight?: number;
  /** Weight of each keyword expansion ranking in keyword fusion RRF (env LLM_REWRITE_KEYWORD_WEIGHT, default 1). */
  rewriteKeywordWeight?: number;
  /** Keep baseline BM25 top1 at index 0 after keyword fusion (env LLM_REWRITE_PROTECT_TOP1, default true). */
  rewriteProtectTop1?: boolean;
  /** Fuse keyword-expanded BM25 hits into the hybrid RRF ranking (env LLM_HYBRID_KEYWORDS_FUSION, default true). */
  hybridKeywordsFusion?: boolean;
  /** Weight of each keyword-expanded BM25 list in hybrid RRF (env LLM_HYBRID_KEYWORDS_WEIGHT, default 0.5). */
  hybridKeywordsWeight?: number;
  /** Merge keyword-expanded BM25 top10 candidates into the hybrid rerank candidate pool (env LLM_HYBRID_KEYWORDS_CANDIDATES, default false). */
  hybridKeywordsCandidates?: boolean;
  /**
   * Hybrid rerank safety: when hybrid fusion + rerank succeed, keep baseline
   * top-5 and only reorder them unless baseline top1 score is below the gate
   * (env LLM_RERANK_HYBRID_SAFE, default true; LLM_RERANK_HYBRID_GATE_SCORE, default 12).
   */
  rerankHybridSafe?: boolean;
  rerankHybridGateScore?: number;
  /** entity-ppr seed/filter tuning (defaults preserve 2b85a9b parity). */
  entityPprSeedWeight?: number;
  entityPprVectorSeedWeight?: number;
  /** Multiplier for hop=0 page seeds before entity-ppr output fusion (default 0.12). */
  entityPprSeedDecay?: number;
  /** Minimum hop=0 decay for entity-ppr seed scores; effective decay = max(SEED_DECAY, SEED_FLOOR) (default 0). */
  entityPprSeedFloor?: number;
  /** Multiplier applied to page-PPR hit scores before entity-ppr fusion (default 1). */
  entityPprPageScale?: number;
  /** Multiplier applied to entity-PPR hit scores before entity-ppr fusion (default 1). */
  entityPprEntityScale?: number;
  entityPprSeedTopK?: number;
  entityPprStructuralFilter?: boolean;
  entityPprDepth1Boost?: boolean;
  entityPprPageSeedWeight?: number;
  entityPprBm25Seeds?: boolean;
  /** Re-rank the post-fusion entity-ppr candidate pool with the configured reranker (env LLM_ENTITY_PPR_RERANK, default false). */
  entityPprRerank?: boolean;
  /** Candidate pool size for entity-ppr rerank (env LLM_ENTITY_PPR_RERANK_CANDIDATES, default 20). */
  entityPprRerankCandidates?: number;
  /** Optional answer endpoint budget / evidence cap. */
  answerEnabled?: boolean;
  answerTimeoutMs?: number;
  answerMaxEvidence?: number;
}

export interface ClickHouseTelemetryConfig {
  enabled: boolean;
  url: string;
  database: string;
  table: string;
  user: string;
  password: string;
  flushIntervalMs: number;
  flushThreshold: number;
  ttlDays: number;
  requestTimeoutMs: number;
}

export interface ServiceConfig {
  /** HTTP server port. */
  port: number;
  /**
   * Service-to-service auth.
   * serviceKey 为空 = 不启用鉴权（向后兼容本地/开发部署）；
   * 非空 = /v3 下除只读白名单外的端点均要求 `Authorization: Bearer <serviceKey>`。
   */
  auth: {
    serviceKey: string;
  };
  /** Data root directory for knowledge assets (git clones, wiki dirs, SQLite). */
  dataDir: string;
  /**
   * SSH 密钥根目录（每用户一对 RSA，clone 时经 GIT_SSH_COMMAND 注入）。
   * 默认 `${dataDir}/ssh-keys` —— 落在已挂载的持久化数据卷内。
   */
  sshKeyDir: string;
  /** SQLite database file path. */
  dbPath: string;
  /** LLM configuration for wiki ingest. */
  llm: LlmConfig;
  /** Log level. */
  logLevel: string;
  /** API route prefix (default: /v3). */
  apiPrefix: string;
  /** Public base URL for service_url generation (e.g. http://10.2.3.4:8421). */
  publicBaseUrl: string;
  /** TMC callback URL for status notifications (empty = no callback). */
  tmcCallbackUrl: string;
  /** Optional ClickHouse request telemetry. Disabled by default. */
  clickhouse: ClickHouseTelemetryConfig;
}

function env(key: string, fallback: string): string {
  const val = process.env[key];
  return val !== undefined && val !== "" ? val : fallback;
}

function envInt(key: string, fallback: number): number {
  const val = process.env[key];
  if (val === undefined || val === "") return fallback;
  const n = parseInt(val, 10);
  return Number.isNaN(n) ? fallback : n;
}

function envOptionalInt(key: string): number | undefined {
  const val = process.env[key];
  if (val === undefined || val === "") return undefined;
  const n = parseInt(val, 10);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function envNumber(key: string, fallback: number): number {
  const val = process.env[key];
  if (val === undefined || val.trim() === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

/**
 * 单 wiki 内阶段1 并发 LLM 抽取数。
 * KNOWLEDGE_WIKI_INGEST_CONCURRENCY，默认 3，clamp 1~10。
 */
export function getIngestConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = parseInt(env.KNOWLEDGE_WIKI_INGEST_CONCURRENCY ?? "", 10);
  return clamp(Number.isNaN(raw) ? 3 : raw, 1, 10);
}

/**
 * 全局 LLM 最大并发数（跨所有 wiki 的 extract + merge）。
 * KNOWLEDGE_LLM_GLOBAL_CONCURRENCY，默认 5，clamp 1~20。
 */
export function getGlobalLlmConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = parseInt(env.KNOWLEDGE_LLM_GLOBAL_CONCURRENCY ?? "", 10);
  return clamp(Number.isNaN(raw) ? 5 : raw, 1, 20);
}

/**
 * 单文件·文本档大小上限（字节）。
 * WIKI_TEXT_FILE_MAX_BYTES，默认 512KB，clamp 1KB~100MB。
 *
 * 变量名不加 `KNOWLEDGE_` 前缀：标准部署下 Panel 与 Knowledge 同处 memory-hub 容器、
 * 共用同一份 .env（deploy/global-images/start-memory-hub.sh），两端同名才不会
 * 出现「Panel 放行、KS 拒绝」的割裂。
 */
export function getWikiTextFileMaxBytes(): number {
  return clamp(envInt("WIKI_TEXT_FILE_MAX_BYTES", 512 * 1024), 1024, 100 * 1024 * 1024);
}

/**
 * 单文件·富文档档大小上限（字节），覆盖 docx/xlsx/pptx/pdf 等。
 * WIKI_BINARY_FILE_MAX_BYTES，默认 10MB，clamp 1KB~200MB。
 *
 * KS service 层的落盘兜底上限同样取此值（不区分扩展名），避免出现语义重复的配置项。
 * 按格式的精确校验在路由层 `maxBytesOf()` 完成（含逐 ext 覆盖）。
 */
export function getWikiBinaryFileMaxBytes(): number {
  return clamp(envInt("WIKI_BINARY_FILE_MAX_BYTES", 10 * 1024 * 1024), 1024, 200 * 1024 * 1024);
}

/**
 * 单格式大小上限的**覆盖表**（可选）。
 *
 * 默认按档位取（`WIKI_TEXT_FILE_MAX_BYTES` / `WIKI_BINARY_FILE_MAX_BYTES`），
 * 部署方可对某一种格式单独设限，格式：`WIKI_FILE_MAX_BYTES__<EXT>=<字节数>`。
 * 例：`WIKI_FILE_MAX_BYTES__PDF=20971520` → pdf 放宽到 20MB。
 *
 * 扩展名大小写不敏感（统一转小写匹配），未配置的格式回落到档位默认值。
 * clamp 1KB~200MB，非法值（非数字/越界）按档位默认处理，不阻断启动。
 *
 * 与档位上限共用 `WIKI_` 前缀：两端同处 memory-hub 容器共用一份 .env，
 * 命名规则一致才不会出现「Panel 放行、KS 拒绝」的割裂。
 */
export function getWikiFileMaxBytesOverrides(): Record<string, number> {
  const out: Record<string, number> = {};
  const prefix = "WIKI_FILE_MAX_BYTES__";
  for (const [key, val] of Object.entries(process.env)) {
    if (!key.startsWith(prefix) || val === undefined || val === "") continue;
    const ext = key.slice(prefix.length).trim().toLowerCase();
    // 去掉可能存在的点号（允许 WIKI_FILE_MAX_BYTES__PDF 或 ...__pdf）
    if (!/^[a-z0-9]+$/.test(ext.replace(/^\./, ""))) continue;
    const n = parseInt(val, 10);
    if (Number.isNaN(n)) continue;
    const normalized = ext.replace(/^\./, "");
    if (!normalized) continue;
    out[normalized] = clamp(n, 1024, 200 * 1024 * 1024);
  }
  return out;
}

function envBool(key: string, fallback: boolean): boolean {
  const val = process.env[key];
  if (val === undefined || val === "") return fallback;
  return ["1", "true", "yes", "on"].includes(val.toLowerCase());
}

function validateClickHouseConfig(config: ClickHouseTelemetryConfig): void {
  if (!config.enabled) return;
  if (!config.url) throw new Error("KNOWLEDGE_CLICKHOUSE_URL is required when telemetry is enabled");
  const url = new URL(config.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("KNOWLEDGE_CLICKHOUSE_URL must use http or https");
  }
  const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
  if (!identifier.test(config.database)) throw new Error("Invalid KNOWLEDGE_CLICKHOUSE_DATABASE");
  if (!identifier.test(config.table)) throw new Error("Invalid KNOWLEDGE_CLICKHOUSE_TABLE");
  if (config.flushIntervalMs < 100) throw new Error("KNOWLEDGE_CLICKHOUSE_FLUSH_INTERVAL_MS must be >= 100");
  if (config.flushThreshold < 1) throw new Error("KNOWLEDGE_CLICKHOUSE_FLUSH_THRESHOLD must be >= 1");
  if (config.ttlDays < 0) throw new Error("KNOWLEDGE_CLICKHOUSE_TTL_DAYS must be >= 0");
  if (config.requestTimeoutMs < 100) throw new Error("KNOWLEDGE_CLICKHOUSE_REQUEST_TIMEOUT_MS must be >= 100");
}

/**
 * Load service configuration from environment variables.
 */
export function loadConfig(): ServiceConfig {
  const clickhouse: ClickHouseTelemetryConfig = {
    enabled: envBool("KNOWLEDGE_CLICKHOUSE_ENABLED", false),
    url: env("KNOWLEDGE_CLICKHOUSE_URL", ""),
    database: env("KNOWLEDGE_CLICKHOUSE_DATABASE", "default"),
    table: env("KNOWLEDGE_CLICKHOUSE_TABLE", "tool_call_logs"),
    user: env("KNOWLEDGE_CLICKHOUSE_USER", "default"),
    password: env("KNOWLEDGE_CLICKHOUSE_PASSWORD", ""),
    flushIntervalMs: envInt("KNOWLEDGE_CLICKHOUSE_FLUSH_INTERVAL_MS", 5000),
    flushThreshold: envInt("KNOWLEDGE_CLICKHOUSE_FLUSH_THRESHOLD", 50),
    ttlDays: envInt("KNOWLEDGE_CLICKHOUSE_TTL_DAYS", 90),
    requestTimeoutMs: envInt("KNOWLEDGE_CLICKHOUSE_REQUEST_TIMEOUT_MS", 5000),
  };
  validateClickHouseConfig(clickhouse);

  const dataDir = expandHome(env("KNOWLEDGE_DATA_DIR", "./data"));

  return {
    port: envInt("PORT", 8421),
    auth: {
      serviceKey: env("KNOWLEDGE_SERVICE_KEY", ""),
    },
    dataDir,
    // 未显式配置 → 落在数据卷内，随 /data/knowledge 一起持久化。
    sshKeyDir: expandHome(env("KNOWLEDGE_SSH_KEY_DIR", join(dataDir, "ssh-keys"))),
    dbPath: expandHome(env("KNOWLEDGE_DB_PATH", "./data/knowledge.db")),
    logLevel: env("LOG_LEVEL", "debug"),
    apiPrefix: env("API_PREFIX", "/v3"),
    publicBaseUrl: env("KNOWLEDGE_PUBLIC_BASE_URL", ""),
    tmcCallbackUrl: env("TMC_CALLBACK_URL", ""),
    clickhouse,
    llm: {
      mode: env("LLM_MODE", "proxy") === "custom" ? "custom" : "proxy",
      protocol: env("LLM_PROTOCOL", "openai") === "anthropic" ? "anthropic" : "openai",
      provider: env("LLM_PROVIDER", "custom"),
      apiKey: env("LLM_API_KEY", ""),
      model: env("LLM_MODEL", "Memory-Model"),
      baseUrl: env("LLM_BASE_URL", ""),
      maxTokens: envInt("LLM_MAX_TOKENS", 32768),
      timeoutMs: envInt("LLM_TIMEOUT_MS", 1200000),
      stream: process.env.LLM_STREAM === "true",
      embeddingBaseUrl: env("LLM_EMBEDDING_BASE_URL", ""),
      embeddingApiKey: env("LLM_EMBEDDING_API_KEY", ""),
      embeddingModel: env("LLM_EMBEDDING_MODEL", ""),
      embeddingDimensions: envOptionalInt("LLM_EMBEDDING_DIMENSIONS"),
      embeddingTimeoutMs: envOptionalInt("LLM_EMBEDDING_TIMEOUT_MS"),
      embeddingMaxInputChars: envOptionalInt("LLM_EMBEDDING_MAX_INPUT_CHARS"),
      embeddingBatchSize: envOptionalInt("LLM_EMBEDDING_BATCH_SIZE"),
      embeddingQueryTimeoutMs: envOptionalInt("LLM_EMBEDDING_QUERY_TIMEOUT_MS"),
      entityVectorEnrich: envBool("LLM_ENTITY_VECTOR_ENRICH", true),
      rerankEnabled: envBool("LLM_RERANK_ENABLED", true),
      rerankMode: env("LLM_RERANK_MODE", "listwise") === "endpoint" ? "endpoint" : "listwise",
      rerankBaseUrl: env("LLM_RERANK_BASE_URL", ""),
      rerankApiKey: env("LLM_RERANK_API_KEY", ""),
      rerankModel: env("LLM_RERANK_MODEL", ""),
      rerankTimeoutMs: envOptionalInt("LLM_RERANK_TIMEOUT_MS"),
      rerankTopN: envInt("LLM_RERANK_TOP_N", 20),
      rerankMaxOutputTokens: envOptionalInt("LLM_RERANK_MAX_OUTPUT_TOKENS"),
      rerankFusion: env("LLM_RERANK_FUSION", "full").toLowerCase() === "rrf" ? "rrf" : "full",
      rerankBaseWeight: envNumber("LLM_RERANK_BASE_WEIGHT", 1),
      rerankLlmWeight: envNumber("LLM_RERANK_LLM_WEIGHT", 1),
      rewriteEnabled: envBool("LLM_REWRITE_ENABLED", true),
      rewriteMode:
        env("LLM_REWRITE_MODE", "keywords") === "hyde"
          ? "hyde"
          : env("LLM_REWRITE_MODE", "keywords") === "multiquery"
            ? "multiquery"
            : "keywords",
      rewriteKeywordsSource:
        env("LLM_REWRITE_KEYWORDS_SOURCE", "deterministic").toLowerCase() === "llm"
          ? "llm"
          : "deterministic",
      rewriteTimeoutMs: envInt("LLM_REWRITE_TIMEOUT_MS", 1500),
      rewriteMaxKeywords: envInt("LLM_REWRITE_MAX_KEYWORDS", 5),
      rewriteMaxOutputTokens: envOptionalInt("LLM_REWRITE_MAX_OUTPUT_TOKENS"),
      rewriteWeightedFusion: envBool("LLM_REWRITE_WEIGHTED_FUSION", false),
      rewriteKeywordTailReplace: envBool("LLM_REWRITE_KEYWORD_TAIL", false),
      rewriteKeywordFusion: envBool("LLM_REWRITE_KEYWORD_FUSION", true),
      rewriteKeywordGateScore: envNumber("LLM_REWRITE_KEYWORD_GATE_SCORE", 11),
      rewriteBaseWeight: envNumber("LLM_REWRITE_BASE_WEIGHT", 2),
      rewriteKeywordWeight: envNumber("LLM_REWRITE_KEYWORD_WEIGHT", 1),
      rewriteProtectTop1: envBool("LLM_REWRITE_PROTECT_TOP1", true),
      hybridKeywordsFusion: envBool("LLM_HYBRID_KEYWORDS_FUSION", true),
      hybridKeywordsWeight: envNumber("LLM_HYBRID_KEYWORDS_WEIGHT", 0.5),
      hybridKeywordsCandidates: envBool("LLM_HYBRID_KEYWORDS_CANDIDATES", false),
      rerankHybridSafe: envBool("LLM_RERANK_HYBRID_SAFE", true),
      rerankHybridGateScore: envNumber("LLM_RERANK_HYBRID_GATE_SCORE", 12),
      entityPprSeedWeight: envNumber("LLM_ENTITY_PPR_SEED_WEIGHT", 0.8),
      entityPprVectorSeedWeight: envNumber("LLM_ENTITY_PPR_VECTOR_SEED_WEIGHT", 0),
      entityPprSeedDecay: envNumber("LLM_ENTITY_PPR_SEED_DECAY", 0.12),
      entityPprSeedFloor: envNumber("LLM_ENTITY_PPR_SEED_FLOOR", 0),
      entityPprPageScale: envNumber("LLM_ENTITY_PPR_PAGE_SCALE", 1),
      entityPprEntityScale: envNumber("LLM_ENTITY_PPR_ENTITY_SCALE", 1),
      entityPprSeedTopK:
        envOptionalInt("LLM_ENTITY_PPR_SEED_TOP_K") ?? envInt("LLM_ENTITY_PPR_SEED_TOPK", 8),
      entityPprStructuralFilter: envBool("LLM_ENTITY_PPR_STRUCTURAL_FILTER", false),
      entityPprDepth1Boost: envBool("LLM_ENTITY_PPR_DEPTH1_BOOST", false),
      entityPprPageSeedWeight: envNumber("LLM_ENTITY_PPR_PAGE_SEED_WEIGHT", 1),
      entityPprBm25Seeds: envBool("LLM_ENTITY_PPR_BM25_SEEDS", true),
      entityPprRerank: envBool("LLM_ENTITY_PPR_RERANK", false),
      entityPprRerankCandidates:
        envOptionalInt("LLM_ENTITY_PPR_RERANK_CANDIDATES") ?? 20,
      answerEnabled: envBool("LLM_ANSWER_ENABLED", true),
      answerTimeoutMs: envInt("LLM_ANSWER_TIMEOUT_MS", 30000),
      answerMaxEvidence: envInt("LLM_ANSWER_MAX_EVIDENCE", 8),
    },
  };
}
