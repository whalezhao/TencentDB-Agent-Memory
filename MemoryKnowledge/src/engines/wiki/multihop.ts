/**
 * Query-focused multi-hop retrieval (LightRAG / HippoRAG 2 inspired) over the
 * wiki page graph.
 *
 * This module implements a lightweight, deterministic local-graph retrieval
 * pass that sits in front of the legacy entity-PPR expansion:
 *
 *   1. LightRAG-style local traversal: start from the top BM25/hybrid seed
 *      pages and walk directed wiki links up to two hops, collecting both
 *      direct neighbours (hop 1) and two-hop neighbours (hop 2) together with
 *      their bridge pages.
 *   2. HippoRAG-2-style recognition memory: score every candidate with
 *      query/seed relevance, bridge relevance, hop distance, page-type prior,
 *      degree normalisation and entity-mention overlap with the top seeds.
 *      Mention overlap uses the typed entity graph (page → entity mentions)
 *      as the passage↔entity projection, without changing the DB schema.
 *   3. Deterministic ranking with stable tie-breaks so repeated searches return
 *      identical result sets (important for caching/parity tests).
 *
 * The caller catches any failure and falls back to the legacy entity-PPR /
 * page-PPR / BFS path, so the new retrieval mode never breaks search.
 */

import type { GraphSearchHit, GraphSearchSeed } from "./graph-search.js";

const ROOT_STRUCTURAL_IDS = new Set(["index", "schema", "purpose", "log", "overview"]);
/** Hard cap on candidate pages to bound expansion cost on very dense graphs. */
const MAX_MULTIHOP_CANDIDATES = 5000;
/** Hard cap on graph walks (seed -> bridge -> candidate) per query. */
const MAX_MULTIHOP_WALKS = 50_000;

/** Page metadata needed by the multi-hop scorer. */
export interface MultiHopPageInfo {
  id: string;
  title: string;
  type?: string;
  snippet?: string;
  relPath?: string;
}

/**
 * Weights for the recognition-memory scorer. All features are normalised to
 * [0, 1] per query (unless noted) so the weights are query-scale independent.
 */
export interface MultiHopScoreWeights {
  seedScoreN: number;
  seedRankInv: number;
  bridgeScoreN: number;
  bridgeRankInv: number;
  hop0: number;
  hop1: number;
  hop2: number;
  pathsN: number;
  bridgesN: number;
  indN: number;
  outdN: number;
  indLog: number;
  outdLog: number;
  concept: number;
  entity: number;
  titleLenN: number;
  descLenN: number;
  entOverlapN: number;
  entCountN: number;
}

/**
 * Tuned defaults. The key signals are:
 *  - demote hop-0 seeds (the caller already has direct BM25 hits) so related
 *    concept pages can surface;
 *  - prefer concept pages and candidates reached from highly-ranked seeds;
 *  - reward candidates reachable via multiple bridges and sharing entities
 *    with the top seeds (HippoRAG recognition memory);
 *  - damp generic high-degree hubs and pages mentioning many entities.
 */
export const DEFAULT_MULTIHOP_WEIGHTS: Readonly<MultiHopScoreWeights> = {
  seedScoreN: 0,
  seedRankInv: 0.3,
  bridgeScoreN: 0.23,
  bridgeRankInv: 0.02,
  hop0: -0.5,
  hop1: -0.1,
  hop2: -0.2,
  pathsN: 0,
  bridgesN: 0.03,
  indN: -0.16,
  outdN: 0,
  indLog: -0.03,
  outdLog: 0,
  concept: 0.4,
  entity: 0,
  titleLenN: 0.19,
  descLenN: 0.14,
  entOverlapN: 0.5,
  entCountN: -0.4,
};

export interface MultiHopSearchOptions {
  seeds: GraphSearchSeed[];
  /** Directed page adjacency (wikilink graph). */
  outAdj: Map<string, Set<string>>;
  inDegree: (id: string) => number;
  outDegree: (id: string) => number;
  getPage: (id: string) => MultiHopPageInfo | undefined;
  /** Entity mention nodes linked from a page (typed entity graph projection). */
  getMentionEntities?: (id: string) => ReadonlySet<string> | undefined;
  limit: number;
  minScore?: number;
  /** How many top seed pages to expand (default 20). */
  seedK?: number;
  /** Expansion depth: 1 or 2 (default 2). */
  maxHop?: number;
  /** Drop root structural / source / mirror pages from candidates (default true). */
  structuralFilter?: boolean;
  weights?: Partial<MultiHopScoreWeights>;
}

/** True for root structural pages and auxiliary source/mirror pages. */
export function isAuxiliaryMultiHopPage(
  id: string,
  page?: Pick<MultiHopPageInfo, "type" | "relPath">,
): boolean {
  const type = (page?.type ?? "").trim().toLowerCase();
  if (ROOT_STRUCTURAL_IDS.has(type)) return true;
  const normalize = (s: string): string =>
    s
      .replace(/\\/g, "/")
      .replace(/^wiki\//i, "")
      .replace(/\.md$/i, "")
      .toLowerCase();
  const idNorm = normalize(id);
  const relNorm = page?.relPath ? normalize(page.relPath) : "";
  const values = [idNorm, relNorm, idNorm.split("/").pop() ?? "", relNorm.split("/").pop() ?? ""];
  if (values.some((v) => ROOT_STRUCTURAL_IDS.has(v))) return true;
  if (idNorm.startsWith("sources/") || idNorm.startsWith("other/")) return true;
  if (relNorm.startsWith("sources/") || relNorm.startsWith("other/")) return true;
  return false;
}

export interface MultiHopCandidateFeatures {
  id: string;
  hop: number;
  viaId?: string;
  seedScoreN: number;
  seedRankInv: number;
  bridgeScoreN: number;
  bridgeRankInv: number;
  hop0: number;
  hop1: number;
  hop2: number;
  pathsN: number;
  bridgesN: number;
  indN: number;
  outdN: number;
  indLog: number;
  outdLog: number;
  concept: number;
  entity: number;
  titleLenN: number;
  descLenN: number;
  entOverlapN: number;
  entCountN: number;
}

export interface MultiHopScoredCandidate extends MultiHopCandidateFeatures {
  score: number;
}

interface InternalCandidate {
  id: string;
  hop: number;
  viaId?: string;
  seedScore: number;
  seedRank: number;
  bridgeScore: number;
  bridgeRank: number;
  paths: number;
  bridges: Set<string>;
  mentions: number;
  overlap: number;
}

/**
 * Collect candidates and compute their normalised features. Exported for unit
 * tests and offline analysis without going through the manager.
 */
export function collectMultiHopCandidates(opts: MultiHopSearchOptions): MultiHopScoredCandidate[] {
  const seedK = Math.max(1, Math.min(Math.floor(opts.seedK ?? 20), 500));
  const maxHop = Math.max(1, Math.min(2, Math.floor(opts.maxHop ?? 2)));
  const seeds = opts.seeds
    .slice(0, seedK)
    .map((s, rank) => ({
      id: s.id,
      score: Number.isFinite(s.score) ? s.score : 0,
      rank,
    }));
  if (seeds.length === 0) return [];
  const seedById = new Map(seeds.map((s) => [s.id, s]));
  const maxSeedScore = Math.max(1, ...seeds.map((s) => s.score));
  const structuralFilter = opts.structuralFilter !== false;
  const pageCache = new Map<string, MultiHopPageInfo | null>();
  const excludedCache = new Map<string, boolean>();
  const pageOf = (id: string): MultiHopPageInfo | undefined => {
    const cached = pageCache.get(id);
    if (cached !== undefined) return cached ?? undefined;
    const page = opts.getPage(id) ?? null;
    pageCache.set(id, page);
    return page ?? undefined;
  };
  const excluded = (id: string): boolean => {
    const cached = excludedCache.get(id);
    if (cached !== undefined) return cached;
    const page = pageOf(id);
    const value = !page || (structuralFilter && isAuxiliaryMultiHopPage(id, page));
    excludedCache.set(id, value);
    return value;
  };

  const cands = new Map<string, InternalCandidate>();
  let walks = 0;
  const add = (
    id: string,
    hop: number,
    seed: { id: string; score: number; rank: number },
    bridgeId: string | undefined,
    viaId: string | undefined,
  ): void => {
    if (++walks > MAX_MULTIHOP_WALKS) return;
    const existing = cands.get(id);
    if (!existing) {
      if (cands.size >= MAX_MULTIHOP_CANDIDATES) return;
      if (excluded(id)) return;
    }
    let c = existing;
    if (!c) {
      c = {
        id,
        hop,
        viaId,
        seedScore: 0,
        seedRank: Number.POSITIVE_INFINITY,
        bridgeScore: 0,
        bridgeRank: Number.POSITIVE_INFINITY,
        paths: 0,
        bridges: new Set(),
        mentions: 0,
        overlap: 0,
      };
      cands.set(id, c);
    }
    if (hop < c.hop) {
      c.hop = hop;
      c.viaId = viaId;
    } else if (hop === c.hop && viaId && !c.viaId) {
      c.viaId = viaId;
    }
    if (seed.score > c.seedScore) c.seedScore = seed.score;
    if (seed.rank < c.seedRank) c.seedRank = seed.rank;
    c.paths += 1;
    if (bridgeId) {
      c.bridges.add(bridgeId);
      const info = seedById.get(bridgeId);
      if (info) {
        if (info.score > c.bridgeScore) c.bridgeScore = info.score;
        if (info.rank < c.bridgeRank) c.bridgeRank = info.rank;
      }
    }
  };

  for (const s of seeds) {
    if (cands.size >= MAX_MULTIHOP_CANDIDATES) break;
    add(s.id, 0, s, undefined, undefined);
    const first = opts.outAdj.get(s.id);
    if (!first) continue;
    for (const b of first) {
      if (cands.size >= MAX_MULTIHOP_CANDIDATES) break;
      if (excluded(b)) continue;
      add(b, 1, s, b, s.id);
      if (maxHop < 2) continue;
      const second = opts.outAdj.get(b);
      if (!second) continue;
      for (const t of second) {
        if (t === s.id) continue;
        add(t, 2, s, b, b);
      }
    }
  }
  if (cands.size === 0) return [];

  // Entity mention projection for recognition memory (HippoRAG-style).
  const seedEntities = new Set<string>();
  if (opts.getMentionEntities) {
    for (const s of seeds.slice(0, 5)) {
      const ents = opts.getMentionEntities(s.id);
      if (!ents) continue;
      for (const e of ents) seedEntities.add(e);
    }
    for (const c of cands.values()) {
      const ents = opts.getMentionEntities(c.id);
      if (!ents || ents.size === 0) continue;
      c.mentions = ents.size;
      let overlap = 0;
      for (const e of ents) if (seedEntities.has(e)) overlap += 1;
      c.overlap = overlap;
    }
  }

  let maxPaths = 1;
  let maxBridges = 1;
  let maxOverlap = 1;
  let maxMentions = 1;
  let maxInd = 1;
  let maxOut = 1;
  const degrees = new Map<string, { ind: number; out: number }>();
  for (const c of cands.values()) {
    const ind = Math.max(0, opts.inDegree(c.id));
    const out = Math.max(0, opts.outDegree(c.id));
    degrees.set(c.id, { ind, out });
    maxPaths = Math.max(maxPaths, c.paths);
    maxBridges = Math.max(maxBridges, c.bridges.size);
    maxOverlap = Math.max(maxOverlap, c.overlap);
    maxMentions = Math.max(maxMentions, c.mentions);
    maxInd = Math.max(maxInd, ind);
    maxOut = Math.max(maxOut, out);
  }
  const logDen = (max: number): number => Math.log1p(max);
  const lpPaths = logDen(maxPaths);
  const lpBridges = logDen(maxBridges);
  const lpOverlap = logDen(maxOverlap);
  const lpMentions = logDen(maxMentions);
  const lpInd = logDen(maxInd);
  const lpOut = logDen(maxOut);

  const features: MultiHopCandidateFeatures[] = [];
  for (const c of cands.values()) {
    const page = pageOf(c.id)!;
    const deg = degrees.get(c.id)!;
    const type = (page.type ?? "").trim().toLowerCase();
    features.push({
      id: c.id,
      hop: c.hop,
      ...(c.viaId ? { viaId: c.viaId } : {}),
      seedScoreN: c.seedScore / maxSeedScore,
      seedRankInv: Number.isFinite(c.seedRank) ? 1 / (1 + c.seedRank) : 0,
      bridgeScoreN: c.bridgeScore / maxSeedScore,
      bridgeRankInv: Number.isFinite(c.bridgeRank) ? 1 / (1 + c.bridgeRank) : 0,
      hop0: c.hop === 0 ? 1 : 0,
      hop1: c.hop === 1 ? 1 : 0,
      hop2: c.hop === 2 ? 1 : 0,
      pathsN: lpPaths > 0 ? Math.log1p(c.paths) / lpPaths : 0,
      bridgesN: lpBridges > 0 ? Math.log1p(c.bridges.size) / lpBridges : 0,
      indN: lpInd > 0 ? Math.log1p(deg.ind) / lpInd : 0,
      outdN: lpOut > 0 ? Math.log1p(deg.out) / lpOut : 0,
      indLog: Math.log1p(deg.ind),
      outdLog: Math.log1p(deg.out),
      concept: type === "concept" ? 1 : 0,
      entity: type === "entity" ? 1 : 0,
      titleLenN: (page.title ?? "").length / 20,
      descLenN: (page.snippet ?? "").length / 100,
      entOverlapN: lpOverlap > 0 ? Math.log1p(c.overlap) / lpOverlap : 0,
      entCountN: lpMentions > 0 ? Math.log1p(c.mentions) / lpMentions : 0,
    });
  }

  const weights: MultiHopScoreWeights = { ...DEFAULT_MULTIHOP_WEIGHTS, ...(opts.weights ?? {}) };
  const keys = Object.keys(weights) as Array<keyof MultiHopScoreWeights>;
  return features
    .map((f) => {
      let score = 0;
      for (const key of keys) score += (weights[key] ?? 0) * f[key];
      return { ...f, score };
    })
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

/** Run the multi-hop scorer and produce GraphSearchHit results. */
export function multiHopSearch(opts: MultiHopSearchOptions): GraphSearchHit[] {
  const ranked = collectMultiHopCandidates(opts);
  if (ranked.length === 0) return [];
  const limit = Math.max(0, Math.floor(opts.limit));
  if (limit === 0) return [];
  const minScore = Number.isFinite(opts.minScore) ? (opts.minScore as number) : 0.1;
  let maxSeedScore = 0;
  for (const s of opts.seeds) {
    if (Number.isFinite(s.score) && s.score > maxSeedScore) maxSeedScore = s.score;
  }
  const scaleBase = Math.max(1, maxSeedScore);
  const maxRaw = ranked[0].score;
  const minRaw = ranked[ranked.length - 1].score;
  const range = maxRaw - minRaw;
  const hits: GraphSearchHit[] = [];
  for (let i = 0; i < ranked.length && hits.length < limit; i++) {
    const c = ranked[i];
    const norm = range > 1e-9 ? (c.score - minRaw) / range : ranked.length > 1 ? 1 - i / (ranked.length - 1) : 1;
    const score = scaleBase * (0.1 + 0.9 * norm);
    if (score < minScore) continue;
    const hit: GraphSearchHit = { id: c.id, score, hop: c.hop };
    const viaId = c.viaId;
    if (c.hop > 0 && viaId) {
      const viaPage = opts.getPage(viaId);
      hit.via = viaPage?.title ?? viaId;
    }
    hits.push(hit);
  }
  return hits;
}
