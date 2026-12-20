/**
 * Graph multi-hop search — BFS expansion over the wiki graph.
 *
 * Starting from BM25 seed hits, walks `[[wikilink]]` edges up to `hop` levels,
 * decaying score per hop. Seeds keep their original BM25 score and hop=0
 * regardless of incoming decayed paths (PRD AC-1). For non-seed nodes reached
 * via multiple paths, the highest score wins (PRD AC-5); BFS layer order
 * guarantees that first arrival fixes the min-hop value, so later, lower-hop
 * arrivals cannot occur and we only need to compare scores.
 *
 * Sized for thousands of pages — plain layer BFS, hard cap on visited count
 * to bound DoS risk on dense graphs.
 */

import type Graph from "graphology";

export interface GraphSearchSeed {
  id: string;
  score: number;
}

export interface GraphSearchHit {
  id: string;
  score: number;
  hop: number;
  /** Title of the previous-hop node on the best-scoring path. Absent for hop=0. */
  via?: string;
}

export interface GraphSearchOptions {
  hop: number;
  decay: number;
  minScore: number;
  /** Hard cap on total visited nodes (PRD §5.1). */
  maxNodes?: number;
}

const DEFAULT_MAX_NODES = 200;

export function graphMultiHopSearch(
  graph: Graph,
  seeds: GraphSearchSeed[],
  opts: GraphSearchOptions,
): GraphSearchHit[] {
  const { hop: maxHop, decay, minScore } = opts;
  const maxNodes = opts.maxNodes ?? DEFAULT_MAX_NODES;

  const seedSet = new Set<string>();
  const best = new Map<string, GraphSearchHit>();

  for (const s of seeds) {
    if (!graph.hasNode(s.id)) continue;
    seedSet.add(s.id);
    const prev = best.get(s.id);
    if (!prev || s.score > prev.score) {
      best.set(s.id, { id: s.id, score: s.score, hop: 0 });
    }
  }

  if (maxHop > 0) {
    let frontier: GraphSearchHit[] = [...best.values()];
    let capped = best.size >= maxNodes;
    for (let h = 1; h <= maxHop && frontier.length > 0 && !capped; h++) {
      const nextFrontier: GraphSearchHit[] = [];
      outer: for (const cur of frontier) {
        const viaLabel = (graph.getNodeAttribute(cur.id, "label") as string | undefined) ?? cur.id;
        for (const nb of graph.neighbors(cur.id)) {
          // Seeds are frozen at hop=0 with BM25 score (PRD AC-1).
          if (seedSet.has(nb)) continue;
          const nbScore = cur.score * decay;
          if (nbScore < minScore) continue;
          const existing = best.get(nb);
          if (existing && existing.score >= nbScore) continue;
          const hit: GraphSearchHit = { id: nb, score: nbScore, hop: existing?.hop ?? h, via: viaLabel };
          best.set(nb, hit);
          // Only push to frontier if first time visited; later upgrades reuse the same hop layer.
          if (!existing) nextFrontier.push(hit);
          if (best.size >= maxNodes) { capped = true; break outer; }
        }
      }
      frontier = nextFrontier;
    }
  }

  const out: GraphSearchHit[] = [];
  for (const hit of best.values()) {
    if (hit.score >= minScore) out.push(hit);
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

export interface PprSearchOptions extends GraphSearchOptions {
  /** PageRank damping factor (default 0.85 per phase-2 spec). */
  damping?: number;
  /** Power-iteration limit (default 20). */
  iterations?: number;
  /** Graph used by the BFS fallback (undirected page graph, when available). */
  fallbackGraph?: Graph;
}

/** One directed edge with a positive weight. */
interface WeightedEdge {
  target: string;
  weight: number;
}

/**
 * Personalized PageRank over the typed/wiki graph (phase 2).
 *
 * Compatibility mapping with the old BFS API:
 *   - `hop` still caps graph distance from a seed (nodes farther away are dropped);
 *   - `decay` still discounts score per hop (`score = pprMass * decay^distance`);
 *   - `minScore` filters the final scaled scores, whose magnitude is kept on the
 *     same scale as the seed scores;
 *   - seeds are frozen at hop=0 and never score below their seed score.
 *
 * Each seed runs its own PPR and is normalized within its own hop layers, then
 * takes the max per node. Doing it per seed keeps a high-scoring seed from
 * suppressing unrelated seeds/components (the old global layer normalization
 * coupled them and broke seed-score independence).
 *
 * Any unusable graph/seed condition falls back to `graphMultiHopSearch`, so a
 * PPR failure can never break search.
 */
export function pprSearch(
  graph: Graph,
  seeds: GraphSearchSeed[],
  opts: PprSearchOptions,
): GraphSearchHit[] {
  // Any exception in PPR or in the BFS fallback must never escape: search has
  // to return whatever text retrieval found rather than 500.
  const fallback = (): GraphSearchHit[] => {
    try {
      return graphMultiHopSearch(opts.fallbackGraph ?? graph, seeds, opts);
    } catch {
      return [];
    }
  };
  try {
    if (opts.hop <= 0 || seeds.length === 0 || graph.order === 0) return fallback();

    const maxNodes = opts.maxNodes ?? DEFAULT_MAX_NODES;
    const damping = Math.min(Math.max(opts.damping ?? 0.85, 0), 1);
    const iterations = Math.max(1, opts.iterations ?? 20);

    // Seeds present in the graph, de-duplicated, best score wins.
    const seedScore = new Map<string, number>();
    for (const s of seeds) {
      if (!graph.hasNode(s.id)) continue;
      const prev = seedScore.get(s.id);
      if (prev === undefined || s.score > prev) seedScore.set(s.id, s.score);
    }
    if (seedScore.size === 0) return [];

    // Reachability parity with the legacy BFS: the old graph was undirected,
    // so a page that only links *into* a seed is still 1 hop away. Build a
    // symmetric adjacency (max weight per direction) instead of following only
    // wikilink/entity out-edges.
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
      /** Insertion-ordered reachable nodes (BFS order). */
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

    if (!globalOrder.some((n) => !seedScore.has(n))) {
      // No expandable edges → same result as pure seeds (BFS semantics).
      return fallback();
    }
    const nodes = new Set(globalOrder);

    const best = new Map<string, GraphSearchHit>();
    for (const reach of reaches) {
      const reachSet = new Set(reach.nodes);
      // PPR over this seed's hop-limited component. Personalization is a point
      // mass on the seed; dangling mass re-enters at the seed.
      let p = new Map<string, number>([[reach.id, 1]]);
      for (let iter = 0; iter < iterations; iter++) {
        const next = new Map<string, number>();
        for (const node of reach.nodes) next.set(node, 0);
        let dangling = 0;
        for (const node of reach.nodes) {
          const mass = p.get(node) ?? 0;
          if (mass === 0) continue;
          // Only follow edges whose target is in this seed's reachable set.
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
          next.set(
            node,
            (1 - damping) * base + damping * ((next.get(node) ?? 0) + dangling * base),
          );
        }
        p = next;
      }

      // Per-hop-layer normalization: within this seed's reach the best node at
      // distance d gets seedScore * decay^d, preserving the legacy BFS scale
      // while PPR mass orders nodes inside the layer.
      const maxPprByDistance = new Map<number, number>();
      for (const node of reach.nodes) {
        const dist = reach.distance.get(node) ?? opts.hop;
        const mass = p.get(node) ?? 0;
        maxPprByDistance.set(dist, Math.max(maxPprByDistance.get(dist) ?? 0, mass));
      }
      for (const node of reach.nodes) {
        const dist = reach.distance.get(node) ?? opts.hop;
        const mass = p.get(node) ?? 0;
        const layerMax = maxPprByDistance.get(dist) ?? 0;
        const relative = layerMax > 0 ? mass / layerMax : 0;
        const pprScore = relative * reach.score * Math.pow(opts.decay, dist);
        const originalSeed = seedScore.get(node);
        let score = pprScore;
        let hop = dist;
        if (originalSeed !== undefined) {
          // Seeds are frozen at hop=0 with their original score (PRD AC-1).
          score = originalSeed;
          hop = 0;
        }
        const existing = best.get(node);
        if (!existing || score > existing.score) {
          const hit: GraphSearchHit = { id: node, score, hop };
          const prev = hop > 0 ? reach.via.get(node) : undefined;
          if (prev) hit.via = (graph.getNodeAttribute(prev, "label") as string | undefined) ?? prev;
          best.set(node, hit);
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
 * PPR safety floor: if PPR's top-K drops any BFS top-K node (possible on dense
 * graphs where a 2-hop node has low PPR mass), use the BFS order for that query.
 * This guarantees hop>0 recall/MRR never regress below the legacy BFS.
 */
export function pprWithBfsFloor(
  pprHits: GraphSearchHit[],
  bfsHits: GraphSearchHit[],
): GraphSearchHit[] {
  const pprIds = new Set(pprHits.map((h) => h.id));
  return bfsHits.every((h) => pprIds.has(h.id)) ? pprHits : bfsHits;
}


/**
 * Query-aware PPR rerank over a BFS candidate set. PPR alone can rank a
 * reachable two-hop target below many one-hop nodes; this keeps the BFS top-K
 * set (no reachability regression) but promotes nodes whose title/snippet
 * matches the query using PPR mass as a secondary signal.
 */
export function rerankPprWithQuery(
  bfsHits: GraphSearchHit[],
  pprHits: GraphSearchHit[],
  relevance: Map<string, number>,
  hop1Scale = 0,
): GraphSearchHit[] {
  const pprScore = new Map(pprHits.map((h) => [h.id, h.score]));
  const maxPpr = pprHits.reduce((m, h) => Math.max(m, h.score), 0);
  return bfsHits
    .map((h) => {
      const p = maxPpr > 0 ? (pprScore.get(h.id) ?? 0) / maxPpr : 0;
      // A query-relevant title/snippet is an entity-link signal: promote it by
      // roughly one hop worth of score, so a relevant 2-hop target can outrank
      // generic 1-hop neighbours while the BFS candidate set is preserved.
      const boost = hop1Scale * (relevance.get(h.id) ?? 0);
      return { ...h, score: h.score * (1 + 0.5 * p) + boost };
    })
    .sort((a, b) => b.score - a.score || a.hop - b.hop || a.id.localeCompare(b.id));
}
