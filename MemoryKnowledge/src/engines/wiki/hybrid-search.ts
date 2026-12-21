/**
 * hybrid-search.ts — BM25 + vector RRF fusion and evidence extraction.
 *
 * Kept as pure functions so ranking/fusion/evidence behaviour is unit-testable
 * without a live LLM, embedding service or index.db.
 */

import { cosineSimilarity } from "./embedding.js";
import type { SearchEvidence } from "./types.js";

/** RRF constant from the literature; small corpus → k=60 works well. */
export const RRF_K = 60;

/**
 * Reciprocal Rank Fusion over ordered id lists (best first).
 * Each list contributes weight/(k + rank) with 1-based rank. Default weights are
 * equal; BM25 can pass a larger weight so a noisy vector list cannot displace
 * strong lexical hits.
 */
export function rrfFuseWeighted(
  rankings: Array<{ ids: string[]; weight?: number }>,
  k: number = RRF_K,
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const { ids, weight = 1 } of rankings) {
    const seen = new Set<string>();
    let rank = 0;
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      rank++;
      scores.set(id, (scores.get(id) ?? 0) + weight / (k + rank));
    }
  }
  return scores;
}

/** Backward-compatible equal-weight RRF. */
export function rrfFuse(rankings: string[][], k: number = RRF_K): Map<string, number> {
  return rrfFuseWeighted(rankings.map((ids) => ({ ids })), k);
}

/** Chunk row shape needed for vector search/evidence. */
export interface ChunkDoc {
  page_id: string;
  source_file: string;
  chunk_index: number;
  start_line: number;
  end_line: number;
  text: string;
}

export interface VectorDoc extends ChunkDoc {
  vec: Float32Array;
}

export interface PageVectorHit {
  id: string;
  score: number;
  /** Best-matching chunk (kept for evidence ranking). */
  chunk: ChunkDoc;
}

/**
 * Cosine top-k over chunk vectors, collapsed to pages (best chunk wins).
 * Zero/negative similarities are dropped: they add no signal and would pollute RRF.
 */
export function vectorRankPages(
  docs: VectorDoc[],
  queryVec: Float32Array,
  topK: number,
): PageVectorHit[] {
  const best = new Map<string, PageVectorHit>();
  for (const doc of docs) {
    if (doc.vec.length !== queryVec.length) continue;
    const score = cosineSimilarity(doc.vec, queryVec);
    if (score <= 0) continue;
    const prev = best.get(doc.page_id);
    if (!prev || score > prev.score) {
      const chunk: ChunkDoc = {
        page_id: doc.page_id,
        source_file: doc.source_file,
        chunk_index: doc.chunk_index,
        start_line: doc.start_line,
        end_line: doc.end_line,
        text: doc.text,
      };
      best.set(doc.page_id, { id: doc.page_id, score, chunk });
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, Math.max(0, topK));
}

/** Unique source chunk with its linked pages (no per-page duplication). */
export interface SourceChunkDoc {
  source_file: string;
  chunk_index: number;
  start_line: number;
  end_line: number;
  text: string;
  page_ids: string[];
}

export interface SourceVectorDoc extends SourceChunkDoc {
  vec: Float32Array;
}

export interface ChunkVectorHit {
  doc: SourceChunkDoc;
  score: number;
}

/** Cosine top-k over **unique source chunks** (one vector per chunk). */
export function vectorRankChunks(
  docs: SourceVectorDoc[],
  queryVec: Float32Array,
  topK: number,
): ChunkVectorHit[] {
  const hits: ChunkVectorHit[] = [];
  for (const doc of docs) {
    if (doc.vec.length !== queryVec.length) continue;
    const score = cosineSimilarity(doc.vec, queryVec);
    if (score <= 0) continue;
    const chunk: SourceChunkDoc = {
      source_file: doc.source_file,
      chunk_index: doc.chunk_index,
      start_line: doc.start_line,
      end_line: doc.end_line,
      text: doc.text,
      page_ids: doc.page_ids,
    };
    hits.push({ doc: chunk, score });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, Math.max(0, topK));
}

/**
 * Map unique chunk hits to pages. A source chunk can be linked to many pages
 * (e.g. one raw source summarized by several pages); without a cap every page
 * receives the same cosine score and floods the fused list. We select at most
 * `maxPagesPerChunk` pages whose title/snippet best matches the query, and
 * discount the no-lexical-evidence fallback.
 */
export function mapChunkHitsToPages(
  hits: ChunkVectorHit[],
  tokens: string[],
  metaById: Map<string, { title: string; snippet: string }>,
  topK: number,
  maxPagesPerChunk = 3,
): PageVectorHit[] {
  const best = new Map<string, PageVectorHit>();
  for (const { doc, score } of hits) {
    const scored = doc.page_ids
      .filter((id) => metaById.has(id))
      .map((id) => {
        const m = metaById.get(id)!;
        return { id, lexical: lexicalChunkScore(`${m.title} ${m.snippet}`, tokens) };
      })
      .sort((a, b) => b.lexical - a.lexical || a.id.localeCompare(b.id));
    const withSignal = scored.filter((x) => x.lexical > 0).slice(0, maxPagesPerChunk);
    const selected = withSignal.length > 0 ? withSignal : scored.slice(0, Math.min(2, maxPagesPerChunk));
    for (const { id, lexical } of selected) {
      const pageScore = score * (lexical > 0 ? 1 : 0.3);
      const prev = best.get(id);
      if (prev && prev.score >= pageScore) continue;
      best.set(id, {
        id,
        score: pageScore,
        chunk: {
          page_id: id,
          source_file: doc.source_file,
          chunk_index: doc.chunk_index,
          start_line: doc.start_line,
          end_line: doc.end_line,
          text: doc.text,
        },
      });
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, Math.max(0, topK));
}

/** Simple lexical score: how many distinct query tokens occur in the chunk. */
export function lexicalChunkScore(text: string, tokens: string[]): number {
  if (!text || tokens.length === 0) return 0;
  const lower = text.toLowerCase();
  const seen = new Set<string>();
  let n = 0;
  for (const token of tokens) {
    if (!token || seen.has(token)) continue;
    seen.add(token);
    if (lower.includes(token)) n++;
  }
  return n;
}

/**
 * Pick a query-centred quote from a chunk. Prefers the first occurrence of any
 * query token, falls back to the chunk head. The returned string is always an
 * exact substring of the original chunk text (no whitespace folding/ellipsis),
 * so callers can verify it against source lines.
 */
export function makeQuote(text: string, tokens: string[], maxLen = 240): string {
  if (!text || !text.trim()) return "";
  if (text.trim().length <= maxLen) return text.trim();
  const lower = text.toLowerCase();
  // Prefer the most discriminative (longest) query token present in the chunk.
  // Picking the earliest token can anchor the quote on a generic character like
  // "不" and miss the actual answer terms ("teleport"/"scoped").
  const ordered = [...new Set(tokens.filter(Boolean))].sort((a, b) => b.length - a.length);
  let hit = -1;
  for (const token of ordered) {
    const idx = lower.indexOf(token.toLowerCase());
    if (idx >= 0) {
      hit = idx;
      break;
    }
  }
  const start = hit < 0 ? 0 : Math.max(0, hit - Math.floor(maxLen / 3));
  const end = Math.min(text.length, start + maxLen);
  let qStart = start;
  let qEnd = end;
  while (qStart < qEnd && /\s/.test(text[qStart]!)) qStart++;
  while (qEnd > qStart && /\s/.test(text[qEnd - 1]!)) qEnd--;
  return text.slice(qStart, qEnd);
}

function lineOffsetAt(text: string, offset: number): number {
  let lines = 0;
  const limit = Math.max(0, Math.min(offset, text.length));
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

/**
 * Build `evidence` for one page from its source chunks.
 * - With a query vector and chunk vectors: rank by cosine.
 * - Otherwise: rank by lexical token overlap (works with zero embedding).
 * Returns at most `maxPerPage` snippets, each with source file + 1-based chunk
 * lines and the exact quote + its own line range.
 */
export function pickEvidence(
  chunks: ChunkDoc[],
  tokens: string[],
  opts: { queryVec?: Float32Array; vectors?: Map<string, Float32Array>; maxPerPage?: number } = {},
): SearchEvidence[] {
  if (chunks.length === 0) return [];
  const maxPerPage = opts.maxPerPage ?? 3;
  const scored = chunks.map((chunk) => {
    let score: number;
    if (opts.queryVec) {
      const vec = opts.vectors?.get(chunkKey(chunk));
      score = vec ? cosineSimilarity(vec, opts.queryVec) : Number.NEGATIVE_INFINITY;
      if (!Number.isFinite(score)) score = lexicalChunkScore(chunk.text, tokens);
    } else {
      score = lexicalChunkScore(chunk.text, tokens);
    }
    return { chunk, score };
  });
  scored.sort((a, b) => b.score - a.score || a.chunk.chunk_index - b.chunk.chunk_index);
  return scored.slice(0, maxPerPage).map(({ chunk }) => {
    const quote = makeQuote(chunk.text, tokens);
    const at = quote ? chunk.text.indexOf(quote) : -1;
    const quoteStartLine = at >= 0 ? chunk.start_line + lineOffsetAt(chunk.text, at) : chunk.start_line;
    const quoteEndLine =
      at >= 0 ? chunk.start_line + lineOffsetAt(chunk.text, at + quote.length) : chunk.start_line;
    return {
      file: chunk.source_file,
      start_line: chunk.start_line,
      end_line: chunk.end_line,
      quote,
      quote_start_line: quoteStartLine,
      quote_end_line: quoteEndLine,
      chunk_index: chunk.chunk_index,
    };
  });
}

export function chunkKey(c: { source_file: string; chunk_index: number }): string {
  return `${c.source_file}\u0000${c.chunk_index}`;
}