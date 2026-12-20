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

export interface QueryRewriteConfig {
  llm?: LlmConfig;
  /** Test/eval injection; takes precedence over llm. */
  client?: Pick<LlmClient, "chat">;
  timeoutMs?: number;
  maxKeywords?: number;
}

const DEFAULT_TIMEOUT_MS = 1500;
const DEFAULT_MAX_KEYWORDS = 5;
// Reasoning models spend output tokens on hidden reasoning before the JSON
// answer. 160 was too small and truncated valid arrays; leave headroom.
const REWRITE_MAX_OUTPUT_TOKENS = 1024;
const cache = new LRUCache<string, string[]>({ max: 256 });

/** Effective rewrite config from LlmConfig; null unless explicitly enabled + complete. */
export function rewriteFromLlmConfig(llm: LlmConfig | null | undefined): QueryRewriteConfig | null {
  if (!llm || !llm.rewriteEnabled) return null;
  if (!llm.baseUrl?.trim() || !llm.apiKey?.trim()) return null;
  return {
    llm,
    timeoutMs: llm.rewriteTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxKeywords: llm.rewriteMaxKeywords ?? DEFAULT_MAX_KEYWORDS,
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

function parseKeywords(text: string, maxKeywords: number): string[] {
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
    if (!kw || kw.length > 80) continue;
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
  const maxKeywords = Math.max(1, cfg.maxKeywords ?? DEFAULT_MAX_KEYWORDS);
  const timeoutMs = Math.max(100, cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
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

  try {
    const client = cfg.client ?? (cfg.llm ? createLlmClient(toRawLlmConfig(cfg.llm)) : null);
    if (!client) return [];
    const raw = await client.chat({
      system:
        "你是知识库检索查询改写助手。把用户问题改写成 2-5 条适合全文/向量检索的短查询短语，" +
        "拆出核心实体、同义说法、英文术语或相关组件名。只输出一个 JSON 字符串数组，不要解释。",
      prompt: `用户问题：${q}\n请输出 JSON 字符串数组。`,
      maxOutputTokens: REWRITE_MAX_OUTPUT_TOKENS,
      temperature: 0,
      abortSignal: AbortSignal.timeout(timeoutMs),
      label: "wiki-rewrite",
    });
    const kws = parseKeywords(raw, maxKeywords).filter((k) => k.toLowerCase() !== q.toLowerCase());
    if (kws.length > 0) cache.set(cacheKey, [...kws]);
    return kws;
  } catch {
    return [];
  }
}
