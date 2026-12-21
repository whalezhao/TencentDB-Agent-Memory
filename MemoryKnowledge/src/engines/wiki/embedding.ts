/**
 * embedding.ts — OpenAI-compatible embedding client (zero new dependencies).
 *
 * Wiki hybrid retrieval only needs a small, optional embedding layer:
 *   - configured via `LLM_EMBEDDING_BASE_URL` / `LLM_EMBEDDING_API_KEY` /
 *     `LLM_EMBEDDING_MODEL` (or a per-instance llm_binding override);
 *   - calls `POST {baseUrl}/embeddings` with `{ model, input: string[] }`,
 *     which is the OpenAI-compatible contract supported by the 246 gateway;
 *   - any failure degrades silently to BM25 — callers must catch and continue.
 *
 * Vectors are stored as float32 BLOBs so no sqlite extension (sqlite-vec) and
 * no new npm dependency is required. Wiki chunks are small; cosine top-k over
 * JS arrays is cheap and keeps deployment unchanged.
 */

import type { LlmConfig } from "../../config.js";

/** Minimal embedding settings needed by ingest/search. */
export interface EmbeddingConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Optional output dimension; forwarded when the provider supports it. */
  dimensions?: number;
  timeoutMs?: number;
  /** Texts per HTTP request (default 16). */
  batchSize?: number;
  /** Per-query budget (ms); abort and fall back to BM25 when exceeded. */
  queryTimeoutMs?: number;
  /**
   * Max characters sent per input (default 2000). Evidence stores the full
   * chunk; only the embedding request is truncated to fit small-context
   * embedding servers.
   */
  maxInputChars?: number;
  /** Enrich entity/triple vector text with page titles/relations (default true). */
  entityVectorEnrich?: boolean;
}

export const DEFAULT_EMBEDDING_TIMEOUT_MS = 15_000;
const DEFAULT_BATCH_SIZE = 16;

/**
 * Build an EmbeddingConfig from the effective LlmConfig (global env or a
 * per-instance binding). Returns null when embedding is not configured.
 */
export function embeddingFromLlmConfig(llm: LlmConfig | null | undefined): EmbeddingConfig | null {
  if (!llm) return null;
  const baseUrl = (llm.embeddingBaseUrl ?? "").trim();
  const model = (llm.embeddingModel ?? "").trim();
  if (!baseUrl || !model) return null;
  return {
    baseUrl,
    model,
    apiKey: (llm.embeddingApiKey ?? "").trim() || undefined,
    dimensions: llm.embeddingDimensions,
    timeoutMs: llm.embeddingTimeoutMs,
    maxInputChars: llm.embeddingMaxInputChars,
    batchSize: llm.embeddingBatchSize,
    queryTimeoutMs: llm.embeddingQueryTimeoutMs,
    entityVectorEnrich: llm.entityVectorEnrich !== false,
  };
}

const DEFAULT_MAX_INPUT_CHARS = 2000;

function endpointOf(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return /\/embeddings$/i.test(base) ? base : `${base}/embeddings`;
}

interface EmbeddingResponse {
  data?: Array<{ embedding?: number[]; index?: number }>;
  error?: { message?: string } | string;
}

/**
 * Embed an array of texts. Throws on HTTP/parse failure; callers that support
 * graceful degradation (ingest/search) must catch.
 */
export async function embedTexts(
  config: EmbeddingConfig,
  texts: string[],
  opts: { signal?: AbortSignal } = {},
): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  const rawBatch = config.batchSize;
  const batchSize =
    typeof rawBatch === "number" && Number.isFinite(rawBatch)
      ? Math.max(1, Math.min(Math.floor(rawBatch), 64))
      : DEFAULT_BATCH_SIZE;
  const out: Float32Array[] = [];
  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    out.push(...(await embedBatch(config, batch, opts.signal)));
  }
  return out;
}

async function embedBatch(
  config: EmbeddingConfig,
  batch: string[],
  externalSignal?: AbortSignal,
): Promise<Float32Array[]> {
  const timeoutMs =
    typeof config.timeoutMs === "number" && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? config.timeoutMs
      : DEFAULT_EMBEDDING_TIMEOUT_MS;
  const maxChars = Math.max(1, config.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS);
  const inputs = batch.map((text) => (text.length > maxChars ? text.slice(0, maxChars) : text));
  const body: Record<string, unknown> = { model: config.model, input: inputs };
  if (typeof config.dimensions === "number" && config.dimensions > 0) {
    body.dimensions = config.dimensions;
  }

  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    // A fresh timeout per attempt: AbortSignal.timeout() is absolute, so
    // reusing it would make the retry fire after the first attempt's deadline.
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = externalSignal
      ? AbortSignal.any([timeoutSignal, externalSignal])
      : timeoutSignal;
    try {
      const res = await fetch(endpointOf(config.baseUrl), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`embedding HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ""}`);
      }
      const json = (await res.json()) as EmbeddingResponse;
      if (!Array.isArray(json.data) || json.data.length !== batch.length) {
        const msg = typeof json.error === "string" ? json.error : json.error?.message;
        throw new Error(`embedding response invalid${msg ? `: ${msg}` : ""}`);
      }
      const ordered = [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      return ordered.map((item, i) => {
        if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
          throw new Error(`embedding response missing vector at index ${i}`);
        }
        return Float32Array.from(item.embedding);
      });
    } catch (err) {
      lastError = err;
      // Retry only once, and never for caller cancellation.
      if (externalSignal?.aborted || attempt === 1) break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Cosine similarity in [−1, 1]; returns 0 for zero-length vectors. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Serialize a float32 vector for SQLite BLOB storage. */
export function vectorToBlob(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

/** Deserialize a SQLite BLOB into a float32 vector (copies unaligned buffers). */
export function blobToVector(blob: Buffer): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 4));
}