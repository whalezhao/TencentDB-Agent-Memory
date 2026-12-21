/**
 * LLM query rewrite / keyword expansion for Chinese colloquial queries.
 *
 * The original query is always kept by the caller; this module only produces
 * extra search phrases. Every failure (unconfigured, timeout, malformed output)
 * returns an empty list so search falls back to the original query alone.
 */
import { createHash } from "node:crypto";
import { LRUCache } from "lru-cache";
import type { LlmConfig } from "../../config.js";
import { createLlmClient, type LlmClient, type RawLlmConfig } from "./ingest-v2/llm.js";

export type RewriteMode = "keywords" | "hyde" | "multiquery";
export type KeywordsSource = "llm" | "deterministic";

export const DETERMINISTIC_KEYWORDS_MAX = 12;
export const DETERMINISTIC_STOP_WORDS = new Set(
  "的了是在和与及或为用并等把被对在中上里到就都而还这那其之于以所如何哪些什么怎么为什么需要是否",
);

/**
 * Deterministic keyword tokens for the BM25 keyword-expansion path:
 * lowercase English/number/underscore tokens first, then CJK 2-4 gram
 * sliding windows. Grams whose first and last chars are both stopwords are
 * skipped; insertion order, deduped, capped at 12.
 */
export function deterministicKeywords(
  query: string,
  maxKeywords = DETERMINISTIC_KEYWORDS_MAX,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (token: string): void => {
    if (out.length >= maxKeywords || seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };
  const q = query.toLowerCase();
  for (const match of q.matchAll(/[a-z0-9_-]{2,}/g)) add(match[0]);
  for (const run of query.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let n = 2; n <= 4; n++) {
      for (let i = 0; i + n <= run.length; i++) {
        const gram = run.slice(i, i + n);
        if (
          DETERMINISTIC_STOP_WORDS.has(gram[0]!) &&
          DETERMINISTIC_STOP_WORDS.has(gram[gram.length - 1]!)
        ) {
          continue;
        }
        add(gram);
      }
    }
  }
  return out;
}

export interface QueryRewriteConfig {
  llm?: LlmConfig;
  /** Test/eval injection; takes precedence over llm. */
  client?: Pick<LlmClient, "chat">;
  timeoutMs?: number;
  maxKeywords?: number;
  /** Output budget override for hyde/multiquery (keywords keeps a fixed short budget). */
  maxOutputTokens?: number;
  /** keywords (default legacy) | hyde | multiquery. */
  mode?: RewriteMode;
  /** Keyword expansion source: deterministic (default) or llm. */
  keywordsSource?: KeywordsSource;
  /** Experimental weighted RRF over keyword expansion lists (default false: append-only safe behavior). */
  weightedFusion?: boolean;
  /** Safe keyword gate (default true): first keyword FTS top1 outside baseline top5 replaces rank 5. */
  keywordTailReplace?: boolean;
  /** Query-level keyword fusion gate (default true): weighted RRF when baseline BM25 top1 score is low. */
  keywordFusion?: boolean;
  /** Baseline BM25 top1 threshold below which keyword fusion activates (default 10). */
  keywordGateScore?: number;
  /** Weight of the original ranking in keyword fusion RRF (default 2). */
  baseWeight?: number;
  /** Weight of each keyword expansion ranking in keyword fusion RRF (default 1). */
  keywordWeight?: number;
  /** Keep baseline BM25 top1 at index 0 after keyword fusion (default true). */
  protectTop1?: boolean;
}

export interface QueryExpansion {
  mode: RewriteMode;
  /** Hypothetical answer passage (hyde mode only). */
  hyde?: string;
  /** Extra keyword phrases (keywords mode) or rewritten queries (multiquery). */
  variants: string[];
}

const DEFAULT_TIMEOUT_MS = 1500;
const DEFAULT_GENERATIVE_TIMEOUT_MS = 8000;
const DEFAULT_MAX_KEYWORDS = 5;
const DEFAULT_MAX_VARIANTS = 3;
export const DEFAULT_REWRITE_KEYWORD_GATE_SCORE = 11;
export const DEFAULT_REWRITE_BASE_WEIGHT = 2;
export const DEFAULT_REWRITE_KEYWORD_WEIGHT = 1;
// Reasoning models spend output tokens on hidden reasoning before the answer.
// Keywords stay on a short budget; HyDE/multiquery need enough headroom for a
// reasoning model to finish producing visible text (default 4096, env override).
const KEYWORDS_MAX_OUTPUT_TOKENS = 1024;
const DEFAULT_GENERATIVE_MAX_OUTPUT_TOKENS = 4096;
const cache = new LRUCache<string, string[]>({ max: 256 });
const expansionCache = new LRUCache<string, QueryExpansion>({ max: 256 });

function normalizeMode(mode: string | undefined): RewriteMode {
  return mode === "hyde" || mode === "multiquery" ? mode : "keywords";
}

/** Keywords stay snappy (1500ms); HyDE/multi-query generate longer text (8000ms). */
function defaultTimeoutForMode(mode: RewriteMode): number {
  return mode === "keywords" ? DEFAULT_TIMEOUT_MS : DEFAULT_GENERATIVE_TIMEOUT_MS;
}

/** One shared abort signal for all retry attempts, so total time stays bounded. */
function createDeadline(timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const err = new Error(`query rewrite deadline exceeded after ${timeoutMs}ms`);
    err.name = "TimeoutError";
    controller.abort(err);
  }, timeoutMs);
  timer.unref?.();
  return { signal: controller.signal, dispose: () => clearTimeout(timer) };
}

function maxOutputTokensForMode(mode: RewriteMode, cfg: QueryRewriteConfig): number {
  if (mode === "keywords") return KEYWORDS_MAX_OUTPUT_TOKENS;
  const override = cfg.maxOutputTokens;
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  return DEFAULT_GENERATIVE_MAX_OUTPUT_TOKENS;
}

/** Effective rewrite config from LlmConfig; null unless explicitly enabled + complete. */
export function rewriteFromLlmConfig(llm: LlmConfig | null | undefined): QueryRewriteConfig | null {
  if (!llm || !llm.rewriteEnabled) return null;
  if (!llm.baseUrl?.trim() || !llm.apiKey?.trim()) return null;
  const mode = normalizeMode(llm.rewriteMode);
  return {
    llm,
    timeoutMs: llm.rewriteTimeoutMs ?? defaultTimeoutForMode(mode),
    maxKeywords: llm.rewriteMaxKeywords ?? DEFAULT_MAX_KEYWORDS,
    ...(llm.rewriteMaxOutputTokens !== undefined
      ? { maxOutputTokens: llm.rewriteMaxOutputTokens }
      : {}),
    mode,
    keywordsSource: llm.rewriteKeywordsSource === "llm" ? "llm" : "deterministic",
    weightedFusion: llm.rewriteWeightedFusion === true,
    keywordTailReplace: llm.rewriteKeywordTailReplace === true,
    keywordFusion: llm.rewriteKeywordFusion !== false,
    keywordGateScore: llm.rewriteKeywordGateScore ?? DEFAULT_REWRITE_KEYWORD_GATE_SCORE,
    baseWeight: llm.rewriteBaseWeight ?? DEFAULT_REWRITE_BASE_WEIGHT,
    keywordWeight: llm.rewriteKeywordWeight ?? DEFAULT_REWRITE_KEYWORD_WEIGHT,
    protectTop1: llm.rewriteProtectTop1 !== false,
  };
}

function toRawLlmConfig(llm: LlmConfig): RawLlmConfig {
  return {
    protocol: llm.protocol,
    provider: llm.provider,
    apiKey: llm.apiKey,
    model: llm.model,
    baseUrl: llm.baseUrl,
    maxTokens: llm.maxTokens,
    timeoutMs: llm.timeoutMs,
    stream: llm.stream,
  };
}

/** Recover complete JSON string literals from a truncated/malformed array. */
function extractJsonStrings(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/"((?:\\.|[^"\\])*)"/g)) {
    try {
      out.push(JSON.parse(`"${m[1]}"`) as string);
    } catch {
      out.push(m[1]!);
    }
  }
  return out;
}

function cleanKeyword(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[\s"'“”‘’\[\]{}]+|[\s"'“”‘’\[\]{}]+$/g, "")
    .trim();
}

function parseKeywords(text: string, maxKeywords: number, maxItemChars = 80): string[] {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  let items: unknown[] | null = null;
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      items = null;
    }
  }
  if (!items && start >= 0) {
    // Truncated JSON (e.g. finish_reason=length) or trailing commas: recover
    // complete quoted strings instead of treating the raw array as keywords.
    const strings = extractJsonStrings(cleaned.slice(start + 1));
    if (strings.length > 0) items = strings;
  }
  if (!items) {
    // Fallback for models that ignore the JSON instruction: one phrase per line.
    items = cleaned
      .split(/[\n,，、;；]+/)
      .map((s) => s.replace(/^[\s\-*•\d.、)）]+/, "").trim())
      .filter(Boolean);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== "string") continue;
    const kw = cleanKeyword(item);
    if (!kw || kw.length > maxItemChars) continue;
    const norm = kw.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(kw);
    if (out.length >= maxKeywords) break;
  }
  return out;
}

/**
 * Expand a query into extra keyword/search phrases (excluding the original).
 * Returns [] when unconfigured or on any failure/timeout.
 */
export async function rewriteQuery(
  query: string,
  cfg: QueryRewriteConfig | null | undefined,
): Promise<string[]> {
  const q = query.trim();
  if (!cfg || !q) return [];
  if (cfg.keywordsSource === "deterministic") return deterministicKeywords(q);
  const maxKeywords = Math.max(1, cfg.maxKeywords ?? DEFAULT_MAX_KEYWORDS);
  const timeoutMs = Math.max(100, cfg.timeoutMs ?? defaultTimeoutForMode(normalizeMode(cfg.mode)));
  const cacheKey = createHash("sha256")
    .update(
      JSON.stringify([
        cfg.llm?.baseUrl ?? "injected",
        cfg.llm?.model ?? "injected",
        cfg.llm?.apiKey ?? "injected",
        maxKeywords,
        q,
      ]),
    )
    .digest("hex");
  const cached = cache.get(cacheKey);
  if (cached) return [...cached];

  const deadline = createDeadline(timeoutMs);
  try {
    const client = cfg.client ?? (cfg.llm ? createLlmClient(toRawLlmConfig(cfg.llm)) : null);
    if (!client) return [];
    const countLabel = maxKeywords >= 2 ? `2-${maxKeywords}` : "1";
    const callOnce = async (): Promise<string[]> => {
      const raw = await client.chat({
        system:
          `你是知识库检索查询改写助手。把用户问题改写成 ${countLabel} 条适合全文/向量检索的短查询短语：` +
          "先列核心实体/术语的中英文写法与可能的页面标题或 slug（如 design-to-code、wiki 实体路径），" +
          "再给口语同义改写。只输出一个 JSON 字符串数组，不要解释。",
        prompt: `用户问题：${q}\n请输出 JSON 字符串数组。`,
        maxOutputTokens: KEYWORDS_MAX_OUTPUT_TOKENS,
        temperature: 0,
        abortSignal: deadline.signal,
        label: "wiki-rewrite",
      });
      return parseKeywords(raw, maxKeywords).filter((k) => k.toLowerCase() !== q.toLowerCase());
    };
    // Reasoning models occasionally finish with finish=stop but no visible
    // keywords; retry once under the same deadline signal before returning empty.
    let kws = await callOnce();
    if (kws.length === 0 && !deadline.signal.aborted) kws = await callOnce();
    if (kws.length > 0) cache.set(cacheKey, [...kws]);
    return kws;
  } catch {
    return [];
  } finally {
    deadline.dispose();
  }
}

function parseHydeText(raw: string): string {
  let text = raw.replace(/```(?:text|markdown|json)?/gi, "").trim();
  if (!text) return "";
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "string") {
      text = parsed;
    } else if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      const candidate = obj.passage ?? obj.text ?? obj.hypothetical ?? obj.answer;
      if (typeof candidate === "string") text = candidate;
    }
  } catch {
    /* plain text is expected */
  }
  text = text.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
  if (!text || /^(INSUFFICIENT_EVIDENCE|无法回答|没有足够证据)$/i.test(text)) return "";
  return text.length > 1600 ? text.slice(0, 1600) : text;
}

/**
 * Mode-aware query expansion.
 * - keywords: legacy keyword phrases (delegates to rewriteQuery).
 * - hyde: one hypothetical answer passage for vector recall.
 * - multiquery: 2–3 rewritten complete search queries.
 * Every failure returns an empty expansion without throwing.
 */
export async function expandQuery(
  query: string,
  cfg: QueryRewriteConfig | null | undefined,
): Promise<QueryExpansion> {
  const q = query.trim();
  const mode = normalizeMode(cfg?.mode);
  if (!cfg || !q) return { mode, variants: [] };
  if (mode === "keywords") {
    return { mode, variants: await rewriteQuery(q, cfg) };
  }
  const timeoutMs = Math.max(100, cfg.timeoutMs ?? defaultTimeoutForMode(mode));
  const maxOutputTokens = maxOutputTokensForMode(mode, cfg);
  const maxItems =
    mode === "multiquery"
      ? Math.max(1, Math.min(DEFAULT_MAX_VARIANTS, cfg.maxKeywords ?? DEFAULT_MAX_VARIANTS))
      : 1;
  const cacheKey = createHash("sha256")
    .update(
      JSON.stringify([
        mode,
        cfg.llm?.baseUrl ?? "injected",
        cfg.llm?.model ?? "injected",
        cfg.llm?.apiKey ?? "injected",
        maxItems,
        maxOutputTokens,
        q,
      ]),
    )
    .digest("hex");
  const cached = expansionCache.get(cacheKey);
  if (cached) {
    return {
      mode: cached.mode,
      ...(cached.hyde ? { hyde: cached.hyde } : {}),
      variants: [...cached.variants],
    };
  }
  const deadline = createDeadline(timeoutMs);
  try {
    const client = cfg.client ?? (cfg.llm ? createLlmClient(toRawLlmConfig(cfg.llm)) : null);
    if (!client) return { mode, variants: [] };
    if (mode === "hyde") {
      const callOnce = async (): Promise<string> => {
        const raw = await client.chat({
          system:
            "你是知识库检索查询扩展助手。根据用户问题写一段 80-200 字的假设性知识库段落，" +
            "描述如果知识库中存在答案，相关页面可能包含的概念、实体、配置项和解释。只输出这段文字，不要标题、标记或解释。",
          prompt: `用户问题：${q}\n请写出假设性检索段落。`,
          maxOutputTokens,
          temperature: 0,
          abortSignal: deadline.signal,
          label: "wiki-rewrite-hyde",
        });
        return parseHydeText(raw);
      };
      let hyde = await callOnce();
      if (!hyde && !deadline.signal.aborted) hyde = await callOnce();
      const result: QueryExpansion = hyde ? { mode, hyde, variants: [] } : { mode, variants: [] };
      if (hyde) expansionCache.set(cacheKey, result);
      return result;
    }
    const callOnce = async (): Promise<string[]> => {
      const raw = await client.chat({
        system:
          "你是知识库检索查询改写助手。把用户问题改写为 2-3 条完整、可直接用于全文/向量检索的查询，" +
          "保留原问题的实体与关键术语，可补充同义说法、英文术语或相关组件名。只输出一个 JSON 字符串数组，不要解释。",
        prompt: `用户问题：${q}\n请输出 JSON 字符串数组。`,
        maxOutputTokens,
        temperature: 0,
        abortSignal: deadline.signal,
        label: "wiki-rewrite-multiquery",
      });
      return parseKeywords(raw, maxItems, 240).filter((k) => k.toLowerCase() !== q.toLowerCase());
    };
    let variants = await callOnce();
    if (variants.length === 0 && !deadline.signal.aborted) variants = await callOnce();
    const result: QueryExpansion = { mode, variants };
    if (variants.length > 0) expansionCache.set(cacheKey, { mode, variants: [...variants] });
    return result;
  } catch {
    return { mode, variants: [] };
  } finally {
    deadline.dispose();
  }
}
