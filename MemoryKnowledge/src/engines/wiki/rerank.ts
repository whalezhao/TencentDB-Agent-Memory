/**
 * Cross-encoder rerank over the top-N fused search seeds.
 *
 * OpenAI-compatible `POST {baseUrl}/rerank` (`{model, query, documents, top_n}`
 * → `{results:[{index, relevance_score|score}]}`). Every failure (unconfigured,
 * timeout, HTTP error, malformed body) returns null so search keeps its existing
 * ordering; rerank is never allowed to fail the request.
 */
import { createHash } from "node:crypto";
import { LRUCache } from "lru-cache";
import type { LlmConfig } from "../../config.js";

export interface RerankConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
  /** Number of top fused hits sent to the reranker (default 20). */
  topN?: number;
  /** Test-only fetch override. */
  fetchImpl?: typeof fetch;
}

export interface RerankHit {
  id: string;
  score: number;
}

export interface RerankChunk {
  text: string;
  source_file?: string;
  start_line?: number;
  end_line?: number;
}

const DEFAULT_TIMEOUT_MS = 1800;
const DEFAULT_TOP_N = 20;
const DEFAULT_DOC_CHARS = 1400;
const cache = new LRUCache<string, number[]>({ max: 256 });

function tokenCoverage(text: string, tokens: string[]): number {
  if (!text || tokens.length === 0) return 0;
  const lower = text.toLowerCase();
  let n = 0;
  for (const token of new Set(tokens)) {
    if (token && lower.includes(token.toLowerCase())) n++;
  }
  return n;
}

/**
 * Build a rich rerank document for one candidate page: title + the 1–2
 * evidence chunks with the highest query-token coverage (fallback: page body /
 * snippet). Truncated to `maxChars` so prompt/truncation limits stay bounded.
 */
export function buildRerankDocument(
  meta: { title?: string; snippet?: string },
  chunks: RerankChunk[],
  queryTokens: string[],
  opts: { maxChars?: number; fallbackBody?: string } = {},
): string {
  const maxChars = Math.max(1, opts.maxChars ?? DEFAULT_DOC_CHARS);
  const title = (meta.title ?? "").trim();
  const candidates = chunks
    .map((chunk, index) => ({
      text: (chunk.text ?? "").trim(),
      index,
      coverage: tokenCoverage(chunk.text ?? "", queryTokens),
    }))
    .filter((c) => c.text.length > 0)
    .sort((a, b) => b.coverage - a.coverage || a.index - b.index);
  const relevant = candidates.filter((c) => c.coverage > 0).slice(0, 2);
  const selected = relevant.length > 0 ? relevant : candidates.slice(0, 1);
  const stripFrontmatter = (text: string): string =>
    text.replace(/^\uFEFF?---\n[\s\S]*?\n---\n?/, "").trim();
  const snippet = stripFrontmatter(meta.snippet ?? "");
  const chunkText = selected.map((c) => c.text).join("\n\n");
  const body =
    selected.length > 0
      ? [snippet, chunkText].filter(Boolean).join("\n\n")
      : [snippet, stripFrontmatter(opts.fallbackBody ?? "")].filter(Boolean).join("\n\n");
  const full = [title, body].filter((s) => s.length > 0).join("\n");
  if (!full) return "";
  return full.length > maxChars ? full.slice(0, maxChars).trimEnd() : full;
}

/** Effective rerank config from LlmConfig; null unless explicitly enabled + complete. */
export function rerankFromLlmConfig(llm: LlmConfig | null | undefined): RerankConfig | null {
  if (!llm || llm.rerankEnabled !== true) return null;
  const baseUrl = llm.rerankBaseUrl?.trim();
  const model = llm.rerankModel?.trim();
  if (!baseUrl || !model) return null;
  return {
    baseUrl,
    apiKey: llm.rerankApiKey?.trim() || undefined,
    model,
    timeoutMs: llm.rerankTimeoutMs,
    topN: llm.rerankTopN,
  };
}

function endpointOf(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return base.endsWith("/rerank") ? base : `${base}/rerank`;
}

function parseScores(data: unknown, expected: number): number[] | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as Record<string, unknown>;
  const raw = Array.isArray(obj.results)
    ? obj.results
    : Array.isArray(obj.data)
      ? obj.data
      : null;
  if (!raw) return null;
  const scores = new Array<number>(expected).fill(Number.NaN);
  let valid = 0;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const idx = Number(r.index);
    const score = Number(r.relevance_score ?? r.score ?? r.logit ?? r.relevance);
    if (!Number.isInteger(idx) || idx < 0 || idx >= expected || !Number.isFinite(score)) continue;
    scores[idx] = score;
    valid++;
  }
  if (valid === 0) return null;
  // Partial responses still reorder the returned subset; missing docs go last.
  let min = Number.POSITIVE_INFINITY;
  for (const s of scores) if (Number.isFinite(s) && s < min) min = s;
  if (!Number.isFinite(min)) min = 0;
  for (let i = 0; i < scores.length; i++) {
    if (!Number.isFinite(scores[i])) scores[i] = min - 1;
  }
  return scores;
}

/** Call the rerank endpoint. Returns one relevance score per document, or null on any failure. */
export async function rerankDocuments(
  cfg: RerankConfig,
  query: string,
  documents: string[],
): Promise<number[] | null> {
  if (documents.length === 0) return [];
  const timeoutMs = Math.max(100, cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const key = createHash("sha256")
    .update(JSON.stringify([endpointOf(cfg.baseUrl), cfg.model, cfg.apiKey ?? "", query, documents]))
    .digest("hex");
  const cached = cache.get(key);
  if (cached) return [...cached];

  const fetchImpl = cfg.fetchImpl ?? fetch;
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    const res = await fetchImpl(endpointOf(cfg.baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: cfg.model,
        query,
        documents,
        top_n: documents.length,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    const scores = parseScores(data, documents.length);
    if (scores) cache.set(key, [...scores]);
    return scores;
  } catch {
    return null;
  }
}

/**
 * Rerank the top-N hits while preserving the original score multiset: the
 * reranker changes order, but scores keep their previous scale so hop/decay and
 * minScore semantics are unchanged. Non-reranked hits stay behind the top-N.
 */
export async function rerankHits<T extends RerankHit>(
  cfg: RerankConfig | null | undefined,
  query: string,
  hits: T[],
  documentOf: (hit: T) => string,
): Promise<{ hits: T[]; reranked: boolean }> {
  if (!cfg || hits.length <= 1) return { hits, reranked: false };
  const topN = Math.max(1, Math.min(cfg.topN ?? DEFAULT_TOP_N, hits.length));
  const top = hits.slice(0, topN);
  let docs: string[];
  try {
    docs = top.map(documentOf);
  } catch {
    return { hits, reranked: false };
  }
  const scores = await rerankDocuments(cfg, query, docs);
  if (!scores) return { hits, reranked: false };
  const order = top
    .map((hit, index) => ({ hit, index, score: scores[index] }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const originalScores = top.map((h) => h.score).sort((a, b) => b - a);
  const reordered = order.map((entry, i) => ({
    ...entry.hit,
    score: originalScores[i] ?? entry.hit.score,
  }));
  return { hits: [...reordered, ...hits.slice(topN)], reranked: true };
}
