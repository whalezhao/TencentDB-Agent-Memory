/**
 * Entity/triple vector sidecar for entity-level PPR.
 *
 * Keeps `index.db` schema untouched: embeddings for entity nodes and
 * entity_edge relation triples are stored next to the wiki as
 * `entity-vectors.json` (model + dimension tagged, atomic rename write).
 * Backfill/reindex regenerate it when an embedding config is available;
 * search reads it lazily and ignores it on model/dimension mismatch.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LRUCache } from "lru-cache";
import type { EntityEdgeRow } from "./index-db.js";
import type { WikiPage } from "./types.js";
import {
  entityDisplayNameFromId,
  isEntityNodeId,
} from "./entity-graph.js";
import { cosineSimilarity, embedTexts, type EmbeddingConfig } from "./embedding.js";

export const ENTITY_VECTORS_FILENAME = "entity-vectors.json";
const SIDECAR_VERSION = 1;

export interface EntityVectorInput {
  id: string;
  kind: "entity" | "triple";
  nodeId: string;
  relatedNodeId?: string;
  text: string;
}

export interface EntityVectorLoaded extends EntityVectorInput {
  vec: Float32Array;
}

export interface EntityVectorsStatus {
  /** Entries present in the sidecar (after skip / successful generation). */
  entries: number;
  /** True when model + dimensions + edge signature matched and no embedding call ran. */
  skipped: boolean;
  /** Present when generation failed or timed out (never thrown to callers). */
  error?: string;
  /** Machine-readable outcome: generated | signature-match | empty | no-embedding | timeout | embedding-failed | ... */
  reason: string;
}

export interface EntityVectorSidecarData {
  version: number;
  model: string;
  dimensions: number;
  signature: string;
  entriesCount: number;
  entries: EntityVectorInput[];
}

export interface EntityVectorMeta {
  model: string;
  dimensions: number;
  signature: string;
  entriesCount: number;
}

interface RawEntry extends EntityVectorInput {
  vec: string;
}

interface RawSidecar {
  version?: number;
  model?: string;
  dimensions?: number;
  signature?: string;
  entriesCount?: number;
  entries?: RawEntry[];
}

interface CachedSidecar {
  mtimeMs: number;
  size: number;
  model: string;
  dimensions: number;
  entries: EntityVectorLoaded[];
}

interface CachedMeta {
  mtimeMs: number;
  size: number;
  meta: EntityVectorMeta;
}

const cache = new LRUCache<string, CachedSidecar>({ max: 32 });
const metaCache = new LRUCache<string, CachedMeta>({ max: 32 });

/** Stable SHA-256 over ordered embeddable inputs (ignores vectors). */
export function entityVectorSignature(entries: EntityVectorInput[]): string {
  const payload = entries.map((e) => [e.id, e.kind, e.nodeId, e.relatedNodeId ?? "", e.text]);
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function entityVectorsPath(projectPath: string): string {
  return join(projectPath, ENTITY_VECTORS_FILENAME);
}

/**
 * Collect embeddable entity nodes and relation triples from typed entity edges.
 * - entity: one entry per synthetic `entity:*` node (display name if available)
 * - triple: one entry per non-mention relation edge source-label-target
 */
export function collectEntityVectorInputs(
  pages: WikiPage[],
  edges: EntityEdgeRow[],
): EntityVectorInput[] {
  const pageTitles = new Map<string, string>();
  for (const p of pages) pageTitles.set(p.id, p.title);
  const names = new Map<string, string>();
  const entityIds = new Set<string>();
  const nameOf = (id: string): string => {
    if (pageTitles.has(id)) return pageTitles.get(id)!;
    if (names.has(id)) return names.get(id)!;
    return entityDisplayNameFromId(id);
  };

  for (const e of edges) {
    if (isEntityNodeId(e.source_id)) entityIds.add(e.source_id);
    if (isEntityNodeId(e.target_id)) entityIds.add(e.target_id);
    if (e.kind === "mention" && isEntityNodeId(e.target_id) && e.label?.trim()) {
      if (!names.has(e.target_id)) names.set(e.target_id, e.label.trim());
    }
    if (isEntityNodeId(e.source_id) && e.label?.trim() && !names.has(e.source_id) && e.kind === "mention") {
      names.set(e.source_id, e.label.trim());
    }
  }

  const out: EntityVectorInput[] = [];
  const seenEntity = new Set<string>();
  for (const id of [...entityIds].sort((a, b) => a.localeCompare(b))) {
    if (seenEntity.has(id)) continue;
    seenEntity.add(id);
    const text = nameOf(id).trim();
    if (!text) continue;
    out.push({ id: `e:${id}`, kind: "entity", nodeId: id, text });
  }

  const seenTriple = new Set<string>();
  for (const e of edges) {
    if (e.kind === "mention") continue;
    const label = e.label?.trim();
    if (!label || !e.source_id || !e.target_id || e.source_id === e.target_id) continue;
    const key = `${e.source_id}\u0000${label}\u0000${e.target_id}`;
    if (seenTriple.has(key)) continue;
    seenTriple.add(key);
    out.push({
      id: `t:${key}`,
      kind: "triple",
      nodeId: e.source_id,
      relatedNodeId: e.target_id,
      text: `${nameOf(e.source_id)} ${label} ${nameOf(e.target_id)}`,
    });
  }
  return out;
}

export interface EntityVectorEncodedEntry extends EntityVectorInput {
  vec: Float32Array;
}

/** Atomically persist a sidecar (writes temp file in the same dir, then renames). */
export function writeEntityVectors(
  projectPath: string,
  model: string,
  dimensions: number,
  entries: EntityVectorEncodedEntry[],
): void {
  const raw: RawSidecar = {
    version: SIDECAR_VERSION,
    model,
    dimensions,
    signature: entityVectorSignature(entries),
    entriesCount: entries.length,
    entries: entries.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      nodeId: entry.nodeId,
      ...(entry.relatedNodeId ? { relatedNodeId: entry.relatedNodeId } : {}),
      text: entry.text,
      vec: Buffer.from(entry.vec.buffer, entry.vec.byteOffset, entry.vec.byteLength).toString("base64"),
    })),
  };
  writeEntityVectorsAtomic(projectPath, raw);
}

/**
 * Build embeddings for all entity/triple inputs and write the sidecar.
 * Non-force calls skip embedding when model, dimensions and edge signature
 * already match the sidecar (millisecond idempotency); failures/timeouts are
 * returned as status rather than thrown.
 */
export async function generateEntityVectors(
  projectPath: string,
  pages: WikiPage[],
  edges: EntityEdgeRow[],
  embedding: EmbeddingConfig | null | undefined,
  opts?: { force?: boolean },
): Promise<EntityVectorsStatus> {
  if (!embedding) return { entries: 0, skipped: false, reason: "no-embedding" };
  const inputs = collectEntityVectorInputs(pages, edges);
  const signature = entityVectorSignature(inputs);
  if (!opts?.force) {
    const meta = readEntityVectorMeta(projectPath);
    const modelMatch = meta?.model === embedding.model;
    const dimsMatch =
      !(typeof embedding.dimensions === "number" && embedding.dimensions > 0) ||
      meta?.dimensions === embedding.dimensions;
    if (meta && modelMatch && dimsMatch && meta.signature === signature) {
      return { entries: meta.entriesCount, skipped: true, reason: "signature-match" };
    }
  }
  if (inputs.length === 0) {
    writeEntityVectors(projectPath, embedding.model, 0, []);
    return { entries: 0, skipped: false, reason: "empty" };
  }
  try {
    const vectors = await embedTexts(
      embedding,
      inputs.map((i) => i.text),
    );
    if (vectors.length !== inputs.length) {
      return {
        entries: 0,
        skipped: false,
        error: `embedding length mismatch: expected ${inputs.length}, got ${vectors.length}`,
        reason: "embedding-failed",
      };
    }
    const dimensions = vectors[0]?.length ?? 0;
    const entries: EntityVectorEncodedEntry[] = [];
    for (let i = 0; i < inputs.length; i++) {
      const vec = vectors[i];
      if (!vec || vec.length !== dimensions || vec.length === 0) continue;
      entries.push({ ...inputs[i]!, vec });
    }
    if (entries.length !== inputs.length) {
      return {
        entries: 0,
        skipped: false,
        error: `embedding vectors invalid for ${inputs.length - entries.length} of ${inputs.length} inputs`,
        reason: "embedding-failed",
      };
    }
    writeEntityVectors(projectPath, embedding.model, dimensions, entries);
    return { entries: entries.length, skipped: false, reason: "generated" };
  } catch (err) {
    const message = err instanceof Error ? `${err.name !== "Error" ? `${err.name}: ` : ""}${err.message}` : String(err);
    const timeout =
      (err as { name?: string } | null)?.name === "TimeoutError" ||
      /timeout|timed out|abort/i.test(message);
    return {
      entries: 0,
      skipped: false,
      error: message,
      reason: timeout ? "timeout" : "embedding-failed",
    };
  }
}

function writeEntityVectorsAtomic(projectPath: string, raw: RawSidecar): void {
  const path = entityVectorsPath(projectPath);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.${Math.floor(Math.random() * 1e6)}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw), "utf-8");
  renameSync(tmp, path);
  cache.delete(path);
  metaCache.delete(path);
}

function decodeBase64Vector(b64: string, dimensions: number): Float32Array | null {
  try {
    const buf = Buffer.from(b64, "base64");
    if (dimensions > 0 && buf.byteLength !== dimensions * 4) return null;
    if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) return null;
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    return new Float32Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 4));
  } catch {
    return null;
  }
}

/** Read only the sidecar metadata/signature without decoding vectors. */
export function readEntityVectorMeta(projectPath: string): EntityVectorMeta | null {
  const path = entityVectorsPath(projectPath);
  if (!existsSync(path)) return null;
  try {
    const st = statSync(path);
    const cached = metaCache.get(path);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.meta;
    const raw = JSON.parse(readFileSync(path, "utf-8")) as RawSidecar;
    if (raw.version !== SIDECAR_VERSION || !raw.model || !Array.isArray(raw.entries)) return null;
    const entries = raw.entries.filter(
      (item): item is RawEntry =>
        !!item && typeof item.text === "string" && typeof item.nodeId === "string" &&
        (item.kind === "entity" || item.kind === "triple"),
    );
    const signature =
      typeof raw.signature === "string" && raw.signature
        ? raw.signature
        : entityVectorSignature(entries.map((e) => ({
            id: e.id,
            kind: e.kind,
            nodeId: e.nodeId,
            ...(e.relatedNodeId ? { relatedNodeId: e.relatedNodeId } : {}),
            text: e.text,
          })));
    const meta: EntityVectorMeta = {
      model: raw.model,
      dimensions: Number(raw.dimensions) || 0,
      signature,
      entriesCount: entries.length,
    };
    metaCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, meta });
    return meta;
  } catch {
    return null;
  }
}

/** Read and decode the sidecar; missing/corrupt returns null. */
export function readEntityVectors(projectPath: string): {
  model: string;
  dimensions: number;
  entries: EntityVectorLoaded[];
} | null {
  const path = entityVectorsPath(projectPath);
  if (!existsSync(path)) return null;
  try {
    const st = statSync(path);
    const cached = cache.get(path);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return { model: cached.model, dimensions: cached.dimensions, entries: cached.entries };
    }
    const raw = JSON.parse(readFileSync(path, "utf-8")) as RawSidecar;
    if (raw.version !== SIDECAR_VERSION || !raw.model || !Array.isArray(raw.entries)) return null;
    const dimensions = Number(raw.dimensions) || 0;
    const entries: EntityVectorLoaded[] = [];
    for (const item of raw.entries) {
      if (!item || typeof item.text !== "string" || typeof item.nodeId !== "string") continue;
      if (item.kind !== "entity" && item.kind !== "triple") continue;
      const vec = decodeBase64Vector(String(item.vec ?? ""), dimensions);
      if (!vec) continue;
      entries.push({
        id: item.id,
        kind: item.kind,
        nodeId: item.nodeId,
        ...(item.relatedNodeId ? { relatedNodeId: item.relatedNodeId } : {}),
        text: item.text,
        vec,
      });
    }
    cache.set(path, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      model: raw.model,
      dimensions,
      entries,
    });
    return { model: raw.model, dimensions, entries };
  } catch {
    return null;
  }
}

/** Undirected relation neighbors (entity/triple endpoints) from sidecar entries. */
export function buildEntityNeighborMap(entries: EntityVectorLoaded[]): Map<string, string[]> {
  const map = new Map<string, Set<string>>();
  const link = (a: string, b: string): void => {
    if (!a || !b || a === b) return;
    let sa = map.get(a);
    if (!sa) {
      sa = new Set();
      map.set(a, sa);
    }
    sa.add(b);
    let sb = map.get(b);
    if (!sb) {
      sb = new Set();
      map.set(b, sb);
    }
    sb.add(a);
  };
  for (const entry of entries) {
    if (entry.kind === "triple" && entry.relatedNodeId) link(entry.nodeId, entry.relatedNodeId);
  }
  return new Map([...map.entries()].map(([node, set]) => [node, [...set]]));
}

/** Top-K entity/triple entries by cosine similarity to the query vector. */
export function rankEntityVectors(
  entries: EntityVectorLoaded[],
  queryVec: Float32Array,
  topK = 8,
): Array<{ entry: EntityVectorLoaded; score: number }> {
  const out: Array<{ entry: EntityVectorLoaded; score: number }> = [];
  for (const entry of entries) {
    if (entry.vec.length !== queryVec.length) continue;
    const score = cosineSimilarity(entry.vec, queryVec);
    if (score > 0) out.push({ entry, score });
  }
  out.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
  return out.slice(0, Math.max(0, topK));
}
