/**
 * Typed entity-relation graph + entity-level Personalized PageRank.
 *
 * The existing `entity_edge` table stores page→page typed relations. Without a
 * schema change we reuse the same table for synthetic entity nodes whose id
 * starts with `entity:` (e.g. `entity:redis-cache`):
 *   - page → entity  (`kind: "mention"`, `label`: entity display name)
 *   - page → entity / entity → page / entity → entity for typed relations whose
 *     endpoint has no wiki page.
 * Public `/v3/wiki/graph` never exposes synthetic nodes; the expanded graph is
 * only used by entity-level PPR with BFS as the safety floor / fallback.
 */
import Graph from "graphology";
import type { EntityEdgeRow } from "./index-db.js";
import type { WikiPage } from "./types.js";
import type { ChunkExtraction } from "./ingest-v2/index.js";
import { slugify } from "./ingest-v2/slug.js";
import {
  graphMultiHopSearch,
  type GraphSearchHit,
  type GraphSearchSeed,
  type PprSearchOptions,
} from "./graph-search.js";

export const ENTITY_PREFIX = "entity:";
const MAX_MENTION_PAGES_PER_ENTITY = 8;

export function isEntityNodeId(id: string): boolean {
  return id.startsWith(ENTITY_PREFIX);
}

export function entityNodeId(name: string): string {
  return `${ENTITY_PREFIX}${slugify(name)}`;
}

function entityDisplayNameFromId(id: string): string {
  return isEntityNodeId(id) ? id.slice(ENTITY_PREFIX.length).replace(/-/g, " ") : id;
}

/** Entity/relation extraction → typed edges, including synthetic entity nodes. */
export function buildEntityGraphEdges(
  pages: WikiPage[],
  extractions: ChunkExtraction[],
): EntityEdgeRow[] {
  if (extractions.length === 0) return [];
  const norm = (s: string): string => slugify(s);
  const pageByNorm = new Map<string, string>();
  for (const p of pages) {
    const idBase = p.id.split("/").pop() ?? p.id;
    for (const key of [p.id, idBase, p.title]) {
      const n = norm(key);
      if (n && !pageByNorm.has(n)) pageByNorm.set(n, p.id);
    }
  }

  const canonicalByNorm = new Map<string, string>();
  const entityNames = new Map<string, Set<string>>();
  const entitySource = new Map<string, { sourceFile: string; sourceChunk: string }>();
  /** sourceFile → (entity id → first chunk in that file that extracted it) */
  const entitySourceChunksByFile = new Map<string, Map<string, string>>();
  const registerName = (name: string, item: ChunkExtraction): string | null => {
    const n = norm(name);
    if (!n) return null;
    let canonical = canonicalByNorm.get(n);
    if (!canonical) {
      canonical = name;
      canonicalByNorm.set(n, name);
    }
    const eid = entityNodeId(canonical);
    if (!entityNames.has(eid)) entityNames.set(eid, new Set());
    const names = entityNames.get(eid)!;
    names.add(name);
    if (!entitySource.has(eid)) {
      entitySource.set(eid, { sourceFile: item.sourceFile, sourceChunk: item.sourceChunk });
    }
    let byFile = entitySourceChunksByFile.get(item.sourceFile);
    if (!byFile) {
      byFile = new Map();
      entitySourceChunksByFile.set(item.sourceFile, byFile);
    }
    if (!byFile.has(eid)) byFile.set(eid, item.sourceChunk);
    return eid;
  };

  for (const item of extractions) {
    for (const entity of item.entities) {
      registerName(entity.name, item);
      for (const alias of entity.aliases ?? []) {
        const n = norm(alias);
        if (n && !canonicalByNorm.has(n)) canonicalByNorm.set(n, entity.name);
        registerName(alias, item);
      }
    }
    for (const rel of item.relations) {
      registerName(rel.source, item);
      registerName(rel.target, item);
    }
  }

  const resolvePage = (name: string): string | null => {
    const n = norm(name);
    if (!n) return null;
    const canonical = canonicalByNorm.get(n) ?? name;
    return pageByNorm.get(norm(canonical)) ?? pageByNorm.get(n) ?? null;
  };
  const resolveNode = (name: string): string | null => {
    const page = resolvePage(name);
    if (page) return page;
    const n = norm(name);
    if (!n) return null;
    const canonical = canonicalByNorm.get(n) ?? name;
    const eid = entityNodeId(canonical);
    return norm(eid.slice(ENTITY_PREFIX.length)) ? eid : null;
  };

  const out: EntityEdgeRow[] = [];
  const seen = new Set<string>();
  const push = (row: EntityEdgeRow, dedupeKey: string): boolean => {
    if (seen.has(dedupeKey)) return false;
    seen.add(dedupeKey);
    out.push(row);
    return true;
  };

  for (const item of extractions) {
    for (const rel of item.relations) {
      const sourceId = resolveNode(rel.source);
      const targetId = resolveNode(rel.target);
      if (!sourceId || !targetId || sourceId === targetId) continue;
      push(
        {
          source_id: sourceId,
          target_id: targetId,
          label: rel.label,
          kind: rel.kind,
          source_file: item.sourceFile,
          source_chunk: item.sourceChunk,
          weight: 1,
        },
        `${sourceId}\u0000${targetId}\u0000${rel.label}\u0000${item.sourceChunk}`,
      );
    }
  }

  // page → entity mention edges: a page mentions an entity when its id/title/
  // content contains any canonical name or alias. Capped per entity to avoid a
  // generic hub connecting the whole wiki.
  const sortedPages = [...pages].sort((a, b) => a.id.localeCompare(b.id));
  const pageText = new Map<string, { lower: string; slugText: string }>();
  for (const p of sortedPages) {
    pageText.set(p.id, {
      lower: `${p.id}\n${p.title}\n${p.content}`.toLowerCase(),
      slugText: `${slugify(p.id)} ${slugify(p.title)}`,
    });
  }
  const mentionCount = new Map<string, number>();
  for (const [eid, names] of [...entityNames.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const info = entitySource.get(eid);
    if (!info) continue;
    const needles: string[] = [];
    for (const name of names) {
      const lower = name.trim().toLowerCase();
      if (lower.length >= 2) needles.push(lower);
      const ns = slugify(name);
      if (ns.length >= 2) needles.push(ns);
    }
    if (needles.length === 0) continue;
    for (const p of sortedPages) {
      if ((mentionCount.get(eid) ?? 0) >= MAX_MENTION_PAGES_PER_ENTITY) break;
      const hay = pageText.get(p.id)!;
      const matched = needles.some((n) => hay.lower.includes(n) || hay.slugText.includes(n));
      if (!matched) continue;
      const display = [...names].sort((a, b) => b.length - a.length)[0] ?? entityDisplayNameFromId(eid);
      // Prefer the page's own source that actually extracted this entity, with
      // its real chunk id. Never invent `${source}#0`; fall back to the
      // extraction that first discovered the entity.
      const pageSources = p.sources ?? [];
      let sourceFile = info.sourceFile;
      let sourceChunk = info.sourceChunk;
      for (const sf of pageSources) {
        const chunk = entitySourceChunksByFile.get(sf)?.get(eid);
        if (chunk) {
          sourceFile = sf;
          sourceChunk = chunk;
          break;
        }
      }
      const pushed = push(
        {
          source_id: p.id,
          target_id: eid,
          label: display,
          kind: "mention",
          source_file: sourceFile,
          source_chunk: sourceChunk,
          weight: 1,
        },
        `${p.id}\u0000${eid}`,
      );
      if (pushed) mentionCount.set(eid, (mentionCount.get(eid) ?? 0) + 1);
    }
  }

  return out;
}

/** Add/merge a directed weighted edge into a graphology graph. */
export function addWeightedDirectedEdge(
  graph: Graph,
  source: string,
  target: string,
  weight: number,
  kind: string,
): void {
  if (!graph.hasNode(source) || !graph.hasNode(target) || source === target) return;
  if (graph.hasEdge(source, target)) {
    const prev = graph.getEdgeAttribute(source, target, "weight") as number | undefined;
    graph.setEdgeAttribute(source, target, "weight", (prev ?? 1) + weight);
  } else {
    graph.addEdge(source, target, { weight, kind });
  }
}

export function ensureEntityNode(graph: Graph, id: string, label?: string): void {
  if (!graph.hasNode(id)) {
    graph.addNode(id, { label: label ?? entityDisplayNameFromId(id), entity: true });
  } else if (label) {
    const current = graph.getNodeAttribute(id, "label") as string | undefined;
    if (!current || current === entityDisplayNameFromId(id)) {
      graph.setNodeAttribute(id, "label", label);
    }
  }
}

export interface EntityPprSearchOptions extends PprSearchOptions {
  /** Only these nodes are emitted as page hits (entity nodes are intermediate). */
  pageIds: Set<string>;
  /** Return [] on error/empty instead of falling back to BFS (caller decides). */
  noFallback?: boolean;
}

interface WeightedEdge {
  target: string;
  weight: number;
}

/**
 * Entity-level Personalized PageRank.
 *
 * Runs power iteration over the expanded graph (visible pages + synthetic
 * entity nodes, symmetric adjacency) up to `hop` graph edges. Entity nodes are
 * projected back onto adjacent pages before per-distance layer normalization,
 * so pages sharing a query-relevant entity become 2-hop candidates. Seeds stay
 * frozen at hop 0. Any error / empty result falls back to page-only BFS.
 */
export function entityPprSearch(
  graph: Graph,
  seeds: GraphSearchSeed[],
  opts: EntityPprSearchOptions,
): GraphSearchHit[] {
  const fallback = (): GraphSearchHit[] => {
    if (opts.noFallback) return [];
    try {
      return graphMultiHopSearch(opts.fallbackGraph ?? graph, seeds, opts).filter((h) =>
        opts.pageIds.has(h.id),
      );
    } catch {
      return [];
    }
  };
  try {
    if (opts.hop <= 0 || seeds.length === 0 || graph.order === 0) return fallback();

    const maxNodes = opts.maxNodes ?? 200;
    const damping = Math.min(Math.max(opts.damping ?? 0.85, 0), 1);
    const iterations = Math.max(1, opts.iterations ?? 20);

    const seedScore = new Map<string, number>();
    for (const s of seeds) {
      if (!graph.hasNode(s.id)) continue;
      const prev = seedScore.get(s.id);
      if (prev === undefined || s.score > prev) seedScore.set(s.id, s.score);
    }
    if (seedScore.size === 0) return [];

    const adjacency = new Map<string, Map<string, number>>();
    const link = (s: string, t: string, weight: number): void => {
      if (!graph.hasNode(s) || !graph.hasNode(t) || s === t) return;
      let row = adjacency.get(s);
      if (!row) {
        row = new Map();
        adjacency.set(s, row);
      }
      row.set(t, Math.max(row.get(t) ?? 0, weight));
    };
    for (const node of graph.nodes()) {
      if (graph.getNodeAttribute(node, "hidden") === true) continue;
      for (const nb of graph.outNeighbors(node)) {
        const w = Number(graph.getEdgeAttribute(node, nb, "weight")) || 1;
        link(node, nb, w);
        link(nb, node, w);
      }
    }
    const outAdj = new Map<string, WeightedEdge[]>();
    for (const [node, targets] of adjacency) {
      outAdj.set(
        node,
        [...targets.entries()].map(([target, weight]) => ({ target, weight })),
      );
    }

    interface SeedReach {
      id: string;
      score: number;
      distance: Map<string, number>;
      via: Map<string, string>;
      nodes: string[];
    }
    const reaches: SeedReach[] = [];
    const seenGlobal = new Set<string>();
    const globalOrder: string[] = [];
    const includeNode = (n: string): void => {
      if (seenGlobal.has(n)) return;
      seenGlobal.add(n);
      globalOrder.push(n);
    };
    for (const [seedId, score] of [...seedScore.entries()].sort((a, b) => b[1] - a[1])) {
      if (globalOrder.length >= maxNodes && !seenGlobal.has(seedId)) continue;
      includeNode(seedId);
      const distance = new Map<string, number>([[seedId, 0]]);
      const via = new Map<string, string>();
      const nodes: string[] = [seedId];
      let frontier = [seedId];
      let capped = false;
      for (let h = 1; h <= opts.hop && frontier.length > 0 && !capped; h++) {
        const nextFrontier: string[] = [];
        for (const cur of frontier) {
          for (const edge of outAdj.get(cur) ?? []) {
            if (distance.has(edge.target)) continue;
            if (seenGlobal.size >= maxNodes) {
              capped = true;
              break;
            }
            distance.set(edge.target, h);
            via.set(edge.target, cur);
            nodes.push(edge.target);
            includeNode(edge.target);
            nextFrontier.push(edge.target);
          }
          if (capped) break;
        }
        frontier = nextFrontier;
      }
      reaches.push({ id: seedId, score, distance, via, nodes });
    }

    // Graph unusable when no seed reaches any neighbor (all isolated nodes).
    // Note: reached nodes may all already be seeds (e.g. entity-vector page
    // seeds cover every visible page); PPR should still score them.
    if (!reaches.some((r) => r.nodes.length > 1)) return fallback();
    const nodes = new Set(globalOrder);
    const best = new Map<string, GraphSearchHit>();

    for (const reach of reaches) {
      const reachSet = new Set(reach.nodes);
      let p = new Map<string, number>([[reach.id, 1]]);
      for (let iter = 0; iter < iterations; iter++) {
        const next = new Map<string, number>();
        for (const node of reach.nodes) next.set(node, 0);
        let dangling = 0;
        for (const node of reach.nodes) {
          const mass = p.get(node) ?? 0;
          if (mass === 0) continue;
          let totalW = 0;
          for (const e of outAdj.get(node) ?? []) {
            if (reachSet.has(e.target) && nodes.has(e.target)) totalW += e.weight;
          }
          if (totalW <= 0) {
            dangling += mass;
            continue;
          }
          for (const e of outAdj.get(node) ?? []) {
            if (!reachSet.has(e.target) || !nodes.has(e.target)) continue;
            next.set(e.target, (next.get(e.target) ?? 0) + (mass * e.weight) / totalW);
          }
        }
        for (const node of reach.nodes) {
          const base = node === reach.id ? 1 : 0;
          next.set(node, (1 - damping) * base + damping * ((next.get(node) ?? 0) + dangling * base));
        }
        p = next;
      }

      // Project entity-node mass back onto adjacent pages (half weight to avoid
      // double counting page mass that already came through the entity).
      const pageMass = new Map<string, number>();
      for (const node of reach.nodes) {
        if (!opts.pageIds.has(node)) continue;
        let mass = p.get(node) ?? 0;
        for (const e of outAdj.get(node) ?? []) {
          if (isEntityNodeId(e.target) && reachSet.has(e.target)) {
            mass += 0.5 * (p.get(e.target) ?? 0);
          }
        }
        pageMass.set(node, mass);
      }
      const maxByDistance = new Map<number, number>();
      for (const [pageId, mass] of pageMass) {
        const dist = reach.distance.get(pageId) ?? opts.hop;
        maxByDistance.set(dist, Math.max(maxByDistance.get(dist) ?? 0, mass));
      }
      for (const [pageId, mass] of pageMass) {
        const dist = reach.distance.get(pageId) ?? opts.hop;
        const layerMax = maxByDistance.get(dist) ?? 0;
        const relative = layerMax > 0 ? mass / layerMax : 0;
        const pprScore = relative * reach.score * Math.pow(opts.decay, dist);
        const originalSeed = seedScore.get(pageId);
        let score = pprScore;
        let hop = dist;
        if (originalSeed !== undefined) {
          score = originalSeed;
          hop = 0;
        }
        const existing = best.get(pageId);
        if (!existing || score > existing.score) {
          const hit: GraphSearchHit = { id: pageId, score, hop };
          const prev = hop > 0 ? reach.via.get(pageId) : undefined;
          if (prev) hit.via = (graph.getNodeAttribute(prev, "label") as string | undefined) ?? prev;
          best.set(pageId, hit);
        }
      }
    }

    const out = [...best.values()].filter((h) => h.score >= opts.minScore);
    out.sort((a, b) => b.score - a.score);
    return out.length > 0 ? out : fallback();
  } catch {
    return fallback();
  }
}

/**
 * Preserve the page-PPR result as a strict floor, then append entity-PPR
 * discoveries only in unused result slots. Returning the page-PPR ordering
 * verbatim for the full top-K guarantees entity-ppr never regresses below PPR;
 * entity-only pages still surface when page-PPR reaches fewer than `limit`
 * pages (e.g. no wikilinks, only shared entities).
 */
export function fuseEntityPprWithPagePpr(
  pagePprHits: GraphSearchHit[],
  entityPprHits: GraphSearchHit[],
  limit: number,
): GraphSearchHit[] {
  const max = Math.max(0, limit);
  if (max === 0) return [];
  const out: GraphSearchHit[] = [];
  const seen = new Set<string>();
  for (const hit of pagePprHits) {
    if (out.length >= max) return out;
    if (seen.has(hit.id)) continue;
    seen.add(hit.id);
    out.push(hit);
  }
  if (out.length >= max) return out;
  const extras = [...entityPprHits]
    .filter((hit) => !seen.has(hit.id))
    .sort((a, b) => b.score - a.score || a.hop - b.hop || a.id.localeCompare(b.id));
  for (const hit of extras) {
    if (out.length >= max) break;
    seen.add(hit.id);
    out.push(hit);
  }
  return out;
}

/**
 * Ranked merge for entity-vector PPR: union page-PPR and entity-PPR hits,
 * keeping the stronger score and shortest hop. Entity-PPR discoveries can
 * therefore enter the top-K (not only unused slots), while page-PPR remains
 * the fallback baseline whenever entity-PPR has no signal.
 */
export interface EntityPprRankOptions {
  /** Query relevance per candidate page id (e.g. lexical title/snippet overlap). */
  relevance?: Map<string, number>;
  /** Max additive boost in score units; defaults to half the strongest base score. */
  relevanceScale?: number;
  /** Pages directly adjacent to query-matched entities (depth-1); receive a bounded small boost. */
  depth1BoostIds?: Set<string>;
  /** Max additive depth-1 boost in score units; defaults to 10% of the strongest base score. */
  depth1BoostScale?: number;
  /** Original BM25 seed order used as the tie-breaker for equal score/hop hits. */
  seedOrder?: string[];
}

export function fuseEntityPprRanked(
  pagePprHits: GraphSearchHit[],
  entityPprHits: GraphSearchHit[],
  limit: number,
  opts: EntityPprRankOptions = {},
): GraphSearchHit[] {
  const max = Math.max(0, limit);
  if (max === 0) return [];
  if (
    entityPprHits.length === 0 &&
    !opts.relevance?.size &&
    !opts.depth1BoostIds?.size
  ) {
    return pagePprHits.slice(0, max);
  }
  const merged = new Map<string, GraphSearchHit>();
  const insertionOrder = new Map<string, number>();
  const absorb = (hit: GraphSearchHit): void => {
    const prev = merged.get(hit.id);
    if (!prev) {
      insertionOrder.set(hit.id, insertionOrder.size);
      merged.set(hit.id, hit);
      return;
    }
    if (hit.score > prev.score) {
      merged.set(hit.id, {
        ...hit,
        hop: Math.min(prev.hop, hit.hop),
        ...(hit.via ?? prev.via ? { via: hit.via ?? prev.via } : {}),
      });
    } else if (hit.hop < prev.hop) {
      merged.set(hit.id, {
        ...prev,
        hop: hit.hop,
        ...(hit.via ?? prev.via ? { via: voteVia(prev, hit) } : {}),
      });
    }
  };
  for (const hit of pagePprHits) absorb(hit);
  for (const hit of entityPprHits) absorb(hit);
  let hits = [...merged.values()];
  const maxBase = hits.reduce((m, h) => Math.max(m, h.score), 0);
  // Query-aware rerank: promote query-relevant low-PPR two-hop targets, but
  // scale the boost by the remaining headroom below the strongest PPR page so
  // a clearly high-PPR page is never overtaken (and default callers unchanged).
  if (opts.relevance && opts.relevance.size > 0 && maxBase > 0) {
    const maxRel = hits.reduce((m, h) => Math.max(m, opts.relevance!.get(h.id) ?? 0), 0);
    if (maxRel > 0) {
      const rawScale = opts.relevanceScale ?? maxBase * 0.5;
      const scale = Math.min(Math.max(0, rawScale), maxBase);
      hits = hits.map((h) => {
        const relNorm = (opts.relevance!.get(h.id) ?? 0) / maxRel;
        if (relNorm <= 0) return h;
        const headroom = Math.max(0, 1 - h.score / maxBase);
        return { ...h, score: Math.min(maxBase, h.score + scale * relNorm * headroom) };
      });
    }
  }
  // Depth-1 entity neighbours: bounded small boost using remaining headroom,
  // never overtaking the strongest base candidate and never re-ranking by
  // global lexical relevance.
  if (opts.depth1BoostIds && opts.depth1BoostIds.size > 0 && maxBase > 0) {
    const rawScale = opts.depth1BoostScale ?? maxBase * 0.1;
    const scale = Math.min(Math.max(0, rawScale), maxBase);
    if (scale > 0) {
      hits = hits.map((h) => {
        if (!opts.depth1BoostIds!.has(h.id)) return h;
        const headroom = Math.max(0, 1 - h.score / maxBase);
        return { ...h, score: Math.min(maxBase, h.score + scale * headroom) };
      });
    }
  }
  const seedRank = new Map<string, number>();
  for (const [index, id] of (opts.seedOrder ?? []).entries()) {
    if (!seedRank.has(id)) seedRank.set(id, index);
  }
  return hits
    .sort((a, b) => {
      const primary = b.score - a.score || a.hop - b.hop;
      if (primary !== 0) return primary;
      const ra = seedRank.get(a.id);
      const rb = seedRank.get(b.id);
      if (ra !== undefined && rb !== undefined && ra !== rb) return ra - rb;
      return (
        (insertionOrder.get(a.id) ?? 0) - (insertionOrder.get(b.id) ?? 0) ||
        a.id.localeCompare(b.id)
      );
    })
    .slice(0, max);
}

function voteVia(a: GraphSearchHit, b: GraphSearchHit): string | undefined {
  return a.hop <= b.hop ? a.via ?? b.via : b.via ?? a.via;
}

export interface EntityVectorSeedHit {
  kind: "entity" | "triple";
  nodeId: string;
  relatedNodeId?: string;
  score: number;
}

/**
 * Fuse entity/triple vector hits into page PPR seeds. Existing page seeds keep
 * their exact score/order; each vector hit becomes an extra PPR seed scaled
 * relative to the strongest page seed (never above it) so page personalization
 * stays dominant while query-matched entities bridge two-hop pages.
 */
export function fuseEntityVectorSeeds(
  pageSeeds: GraphSearchSeed[],
  hits: EntityVectorSeedHit[],
  opts: {
    topK?: number;
    weight?: number;
    pageWeight?: number;
    /** Secondary hit group (e.g. vector seeds) with an independent weight. */
    extraHits?: EntityVectorSeedHit[];
    extraWeight?: number;
  } = {},
): GraphSearchSeed[] {
  const pageWeight =
    Number.isFinite(opts.pageWeight) && (opts.pageWeight as number) >= 0
      ? (opts.pageWeight as number)
      : 1;
  const rawPage = new Map<string, number>();
  for (const seed of pageSeeds) {
    rawPage.set(seed.id, Math.max(rawPage.get(seed.id) ?? Number.NEGATIVE_INFINITY, seed.score));
  }
  // pageWeight=0 → entity/triple seeds only (page seeds excluded entirely).
  const byId = new Map<string, number>();
  if (pageWeight > 0) {
    for (const [id, score] of rawPage) byId.set(id, score * pageWeight);
  }
  const topK = Math.max(0, opts.topK ?? 8);
  let maxPage = 0.000001;
  for (const seed of rawPage.values()) {
    if (Number.isFinite(seed) && seed > maxPage) maxPage = seed;
  }
  const applyHits = (group: EntityVectorSeedHit[], weight: number) => {
    const effectiveWeight = Math.max(0, Number.isFinite(weight) ? weight : 0);
    if (effectiveWeight <= 0) return;
    const selected = group
      .filter((h) => Number.isFinite(h.score) && h.score > 0 && !!h.nodeId)
      .sort((a, b) => b.score - a.score || a.nodeId.localeCompare(b.nodeId))
      .slice(0, topK);
    const maxHit = selected[0]?.score ?? 0;
    if (maxHit <= 0) return;
    const base = maxPage * effectiveWeight;
    for (const hit of selected) {
      const scaled = base * (hit.score / maxHit);
      if (scaled <= 0) continue;
      const endpoints =
        hit.kind === "triple" && hit.relatedNodeId ? [hit.nodeId, hit.relatedNodeId] : [hit.nodeId];
      for (const id of endpoints) {
        if (!id) continue;
        // Preserve an existing page seed score; only add missing endpoints.
        if (!byId.has(id)) byId.set(id, scaled);
        else if (isEntityNodeId(id)) byId.set(id, Math.max(byId.get(id)!, scaled));
      }
    }
  };
  applyHits(hits, opts.weight ?? 0.8);
  applyHits(opts.extraHits ?? [], opts.extraWeight ?? 0);
  return [...byId.entries()].map(([id, score]) => ({ id, score }));
}

/**
 * Union BFS top-K (safety candidate floor) with entity-PPR discoveries and
 * rerank using query relevance. BFS hits keep their score when PPR has none;
 * PPR hits use their PPR score; query relevance adds a bounded boost.
 */
export function rankEntityPprWithBfs(
  bfsHits: GraphSearchHit[],
  entityPprHits: GraphSearchHit[],
  relevance: Map<string, number>,
  relevanceScale: number,
): GraphSearchHit[] {
  const bfsMap = new Map(bfsHits.map((h) => [h.id, h]));
  const pprMap = new Map(entityPprHits.map((h) => [h.id, h]));
  const ids = new Set<string>([...bfsMap.keys(), ...pprMap.keys()]);
  const maxRel = Math.max(0, ...[...relevance.values()]);
  const baseHits = (id: string): GraphSearchHit => {
    const ppr = pprMap.get(id);
    const bfs = bfsMap.get(id);
    if (ppr && bfs) {
      // Prefer PPR order but never lose BFS reachability.
      return {
        ...ppr,
        hop: Math.min(ppr.hop, bfs.hop),
        score: Math.max(ppr.score, bfs.score),
        ...(ppr.via ?? bfs.via ? { via: ppr.via ?? bfs.via } : {}),
      };
    }
    return (ppr ?? bfs)!;
  };
  const out: GraphSearchHit[] = [];
  for (const id of ids) {
    const hit = baseHits(id);
    const rel = relevance.get(id) ?? 0;
    const relNorm = maxRel > 0 ? rel / maxRel : 0;
    out.push({ ...hit, score: hit.score + (relNorm > 0 ? relevanceScale * relNorm : 0) });
  }
  out.sort((a, b) => b.score - a.score || a.hop - b.hop || a.id.localeCompare(b.id));
  return out;
}

export interface EntityLexicalMatch {
  kind: "entity";
  nodeId: string;
  score: number;
}

export interface EntityLexicalMatchOptions {
  /** Optional caller tokens (e.g. manager.tokenize(query)) to improve CJK/latin matching. */
  tokens?: string[];
  topK?: number;
}

function compactMatchText(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}_-]+/gu, "");
}

/**
 * Match query text against entity-node display names (CJK phrase containment or
 * latin token-boundary phrase/all-token match). Returns vector-seed-compatible
 * hits so entity-ppr can run without embedding configuration; scores are
 * normalized to <= 1 and scaled by fuseEntityVectorSeeds relative to page seeds.
 */
export function matchEntityNodesByQuery(
  graph: Graph,
  query: string,
  opts: EntityLexicalMatchOptions = {},
): EntityLexicalMatch[] {
  const rawQuery = (query ?? "").trim();
  const topK = Math.max(0, opts.topK ?? 8);
  if (!rawQuery || topK === 0) return [];
  const queryLower = rawQuery.toLowerCase();
  const queryCompact = compactMatchText(rawQuery);
  if (!queryCompact) return [];
  const queryTokens = new Set<string>();
  for (const t of opts.tokens ?? []) {
    const n = t.toLowerCase().trim();
    if (n) queryTokens.add(n);
  }
  for (const t of queryLower.split(/[^\p{L}\p{N}]+/u)) {
    if (t) queryTokens.add(t);
  }

  const candidates: Array<{ nodeId: string; score: number }> = [];
  graph.forEachNode((node, attrs) => {
    if (!isEntityNodeId(node)) return;
    const labels: string[] = [];
    const attrLabel = typeof attrs.label === "string" ? attrs.label : "";
    if (attrLabel) labels.push(attrLabel);
    const derived = entityDisplayNameFromId(node);
    if (derived && !labels.includes(derived)) labels.push(derived);
    let best = 0;
    for (const label of labels) {
      const lower = label.trim().toLowerCase();
      const compact = compactMatchText(label);
      if (!lower || compact.length < 2) continue;
      const hasCjk = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(label);
      let matched = false;
      if (hasCjk) {
        matched = queryCompact.includes(compact);
      } else {
        const escaped = lower
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          .replace(/\s+/g, "\\s+");
        matched = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(queryLower);
        if (!matched) {
          const nameTokens = lower.split(/[^a-z0-9]+/).filter(Boolean);
          matched = nameTokens.length > 0 && nameTokens.every((t) => queryTokens.has(t));
        }
      }
      if (!matched) continue;
      const specificity = compact.length / Math.max(compact.length, queryCompact.length);
      best = Math.max(best, 0.7 + 0.3 * specificity);
    }
    if (best > 0) candidates.push({ nodeId: node, score: best });
  });
  return candidates
    .sort((a, b) => b.score - a.score || a.nodeId.localeCompare(b.nodeId))
    .slice(0, topK)
    .map((c) => ({ kind: "entity" as const, nodeId: c.nodeId, score: c.score }));
}

/**
 * Collect visible pages directly adjacent (depth 1, either direction) to the
 * given entity nodes in the expanded entity graph. Used by entity-ppr to give
 * query-linked direct neighbours a bounded small candidate boost.
 */
export function collectEntityDepth1Pages(
  graph: Graph,
  entityIds: Iterable<string>,
  pageIds: Set<string>,
): Set<string> {
  const pages = new Set<string>();
  const add = (id: string): void => {
    if (pageIds.has(id) && !isEntityNodeId(id)) pages.add(id);
  };
  for (const entityId of entityIds) {
    if (!entityId || !graph.hasNode(entityId)) continue;
    try {
      for (const nb of graph.outNeighbors(entityId)) add(nb);
    } catch {
      /* ignore unsupported direction */
    }
    if (graph.type !== "undirected") {
      try {
        for (const nb of graph.inNeighbors(entityId)) add(nb);
      } catch {
        /* ignore unsupported direction */
      }
    } else {
      try {
        for (const nb of graph.neighbors(entityId)) add(nb);
      } catch {
        /* ignore */
      }
    }
  }
  return pages;
}

export { entityDisplayNameFromId };
