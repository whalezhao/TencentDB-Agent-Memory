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
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
const MAX_ENTITY_VECTOR_TEXT_CHARS = 200;
const MAX_ENTITY_VECTOR_PAGES = 5;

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
  signature: string;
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

export interface CollectEntityVectorOptions {
  /** Enrich entity/triple text with adjacent page titles and relation descriptions (default true). */
  enrich?: boolean;
}

function truncateEntityVectorText(text: string): string {
  return text.length > MAX_ENTITY_VECTOR_TEXT_CHARS
    ? text.slice(0, MAX_ENTITY_VECTOR_TEXT_CHARS).trimEnd()
    : text;
}

/**
 * Collect embeddable entity nodes and relation triples from typed entity edges.
 * - entity: one entry per synthetic `entity:*` node. With enrichment (default),
 *   text = name + adjacent page titles (≤5) + incident relation descriptions
 *   (deduped, ≤200 chars), so plain name-only vectors gain page/relation context.
 * - triple: one entry per non-mention relation edge source-label-target, with
 *   source/target entity page titles appended when available.
 */
export function collectEntityVectorInputs(
  pages: Array<Pick<WikiPage, "id" | "title">>,
  edges: EntityEdgeRow[],
  opts?: CollectEntityVectorOptions,
): EntityVectorInput[] {
  const enrich = opts?.enrich !== false;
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

  const neighborPageTitles = new Map<string, string[]>();
  const entityRelations = new Map<string, string[]>();
  if (enrich) {
    const addTitle = (entityId: string, pageId: string): void => {
      const title = pageTitles.get(pageId)?.trim();
      if (!title) return;
      const list = neighborPageTitles.get(entityId) ?? [];
      if (!list.includes(title)) list.push(title);
      neighborPageTitles.set(entityId, list);
    };
    const addRelation = (entityId: string, description: string): void => {
      const list = entityRelations.get(entityId) ?? [];
      if (!list.includes(description)) list.push(description);
      entityRelations.set(entityId, list);
    };
    for (const e of edges) {
      if (isEntityNodeId(e.source_id) && pageTitles.has(e.target_id)) {
        addTitle(e.source_id, e.target_id);
      }
      if (isEntityNodeId(e.target_id) && pageTitles.has(e.source_id)) {
        addTitle(e.target_id, e.source_id);
      }
      if (e.kind === "mention") continue;
      const label = e.label?.trim();
      if (!label || !e.source_id || !e.target_id || e.source_id === e.target_id) continue;
      const description = `${nameOf(e.source_id)} ${label} ${nameOf(e.target_id)}`;
      if (isEntityNodeId(e.source_id)) addRelation(e.source_id, description);
      if (isEntityNodeId(e.target_id)) addRelation(e.target_id, description);
    }
  }

  const out: EntityVectorInput[] = [];
  const seenEntity = new Set<string>();
  for (const id of [...entityIds].sort((a, b) => a.localeCompare(b))) {
    if (seenEntity.has(id)) continue;
    seenEntity.add(id);
    let text = nameOf(id).trim();
    if (!text) continue;
    if (enrich) {
      const parts = [text];
      const titles = neighborPageTitles.get(id) ?? [];
      if (titles.length > 0) {
        parts.push(`pages: ${titles.slice(0, MAX_ENTITY_VECTOR_PAGES).join(", ")}`);
      }
      const relations = entityRelations.get(id) ?? [];
      if (relations.length > 0) {
        parts.push(`relations: ${relations.join("; ")}`);
      }
      text = truncateEntityVectorText(parts.join(" | "));
    }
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
    let text = `${nameOf(e.source_id)} ${label} ${nameOf(e.target_id)}`;
    if (enrich) {
      const contextTitles: string[] = [];
      for (const endpoint of [e.source_id, e.target_id]) {
        if (!isEntityNodeId(endpoint)) continue;
        for (const title of neighborPageTitles.get(endpoint) ?? []) {
          if (!text.includes(title) && !contextTitles.includes(title)) contextTitles.push(title);
        }
      }
      if (contextTitles.length > 0) {
        text = `${text} | pages: ${contextTitles.slice(0, MAX_ENTITY_VECTOR_PAGES).join(", ")}`;
      }
      text = truncateEntityVectorText(text);
    }
    out.push({
      id: `t:${key}`,
      kind: "triple",
      nodeId: e.source_id,
      relatedNodeId: e.target_id,
      text,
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
  pages: Array<Pick<WikiPage, "id" | "title">>,
  edges: EntityEdgeRow[],
  embedding: EmbeddingConfig | null | undefined,
  opts?: { force?: boolean },
): Promise<EntityVectorsStatus> {
  if (!embedding) return { entries: 0, skipped: false, reason: "no-embedding" };
  const inputs = collectEntityVectorInputs(pages, edges, {
    enrich: embedding.entityVectorEnrich !== false,
  });
  const signature = entityVectorSignature(inputs);
  const meta = readEntityVectorMeta(projectPath);
  const modelMatch = meta?.model === embedding.model;
  const dimsMatch =
    !(typeof embedding.dimensions === "number" && embedding.dimensions > 0) ||
    meta?.dimensions === embedding.dimensions;
  const signatureMatch = !!meta && modelMatch && dimsMatch && meta.signature === signature;
  if (!opts?.force && signatureMatch) {
    return { entries: meta.entriesCount, skipped: true, reason: "signature-match" };
  }
  // A sidecar with an older signature/model/dimensions is stale. Remove it
  // before regenerating so a failure or timeout cannot leave old-signature
  // vectors behind to be used as seeds.
  if (meta && !signatureMatch) {
    removeEntityVectors(projectPath);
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

/** Delete the sidecar (used when its signature/model/dimensions are stale). */
export function removeEntityVectors(projectPath: string): void {
  const path = entityVectorsPath(projectPath);
  try {
    unlinkSync(path);
  } catch {
    /* missing file is fine */
  }
  cache.delete(path);
  metaCache.delete(path);
}

function sidecarSignatureInputs(raw: RawSidecar): EntityVectorInput[] {
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  return entries
    .filter(
      (item): item is RawEntry =>
        !!item &&
        typeof item.text === "string" &&
        typeof item.nodeId === "string" &&
        (item.kind === "entity" || item.kind === "triple"),
    )
    .map((e) => ({
      id: e.id,
      kind: e.kind,
      nodeId: e.nodeId,
      ...(e.relatedNodeId ? { relatedNodeId: e.relatedNodeId } : {}),
      text: e.text,
    }));
}

function sidecarSignature(raw: RawSidecar): string {
  if (typeof raw.signature === "string" && raw.signature) return raw.signature;
  return entityVectorSignature(sidecarSignatureInputs(raw));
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
    const signature = sidecarSignature(raw);
    const meta: EntityVectorMeta = {
      model: raw.model,
      dimensions: Number(raw.dimensions) || 0,
      signature,
      entriesCount: sidecarSignatureInputs(raw).length,
    };
    metaCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, meta });
    return meta;
  } catch {
    return null;
  }
}

export interface EntityVectorReadExpectation {
  model?: string;
  dimensions?: number;
  /** SHA-256 of the current collectEntityVectorInputs(pages, edges). */
  signature?: string;
}

function matchesExpectation(
  data: { model: string; dimensions: number; signature: string },
  expected?: EntityVectorReadExpectation,
): boolean {
  if (!expected) return true;
  if (expected.model !== undefined && data.model !== expected.model) return false;
  if (expected.dimensions !== undefined && data.dimensions !== expected.dimensions) return false;
  if (expected.signature !== undefined && data.signature !== expected.signature) return false;
  return true;
}

/** Read and decode the sidecar; missing/corrupt/mismatched returns null. */
export function readEntityVectors(
  projectPath: string,
  expected?: EntityVectorReadExpectation,
): {
  model: string;
  dimensions: number;
  signature: string;
  entries: EntityVectorLoaded[];
} | null {
  const path = entityVectorsPath(projectPath);
  if (!existsSync(path)) return null;
  try {
    const st = statSync(path);
    const cached = cache.get(path);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      if (!matchesExpectation(cached, expected)) return null;
      return {
        model: cached.model,
        dimensions: cached.dimensions,
        signature: cached.signature,
        entries: cached.entries,
      };
    }
    const raw = JSON.parse(readFileSync(path, "utf-8")) as RawSidecar;
    if (raw.version !== SIDECAR_VERSION || !raw.model || !Array.isArray(raw.entries)) return null;
    const dimensions = Number(raw.dimensions) || 0;
    const signature = sidecarSignature(raw);
    if (!matchesExpectation({ model: raw.model, dimensions, signature }, expected)) return null;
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
      signature,
      entries,
    });
    return { model: raw.model, dimensions, signature, entries };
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
