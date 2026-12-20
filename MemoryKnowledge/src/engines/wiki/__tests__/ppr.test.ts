import Graph from "graphology";
import { describe, expect, it } from "vitest";
import { graphMultiHopSearch, pprSearch, pprWithBfsFloor, rerankPprWithQuery } from "../graph-search.js";

function typedGraph(): Graph {
  const g = new Graph({ multi: false, type: "directed" });
  for (const id of ["seed", "a", "b", "x", "y"]) {
    g.addNode(id, { label: id });
  }
  // `x` is reached at hop 2 through two paths (a and b); `y` through one (a).
  // PPR should rank the multi-path node above the single-path node in that layer.
  g.addEdge("seed", "a", { weight: 1, kind: "wikilink" });
  g.addEdge("seed", "b", { weight: 1, kind: "wikilink" });
  g.addEdge("a", "x", { weight: 1, kind: "uses" });
  g.addEdge("b", "x", { weight: 1, kind: "uses" });
  g.addEdge("a", "y", { weight: 1, kind: "related" });
  return g;
}

describe("pprSearch", () => {
  it("ranks a node reached through multiple paths above a single-path node in the same layer", () => {
    const hits = pprSearch(typedGraph(), [{ id: "seed", score: 10 }], {
      hop: 3,
      decay: 1,
      minScore: 0,
      damping: 0.85,
    });
    const score = (id: string) => hits.find((h) => h.id === id)?.score ?? -1;

    expect(score("x")).toBeGreaterThan(score("y"));
    expect(score("y")).toBeGreaterThan(0);
    // Seeds stay at hop 0 and keep their original score.
    expect(hits.find((h) => h.id === "seed")).toMatchObject({ hop: 0, score: 10 });
    expect(hits.find((h) => h.id === "x")?.hop).toBe(2);
  });

  it("maps decay/minScore/hop onto the PPR result", () => {
    const base = { hop: 3, decay: 1, minScore: 0, damping: 0.85 };
    const withDecay = pprSearch(typedGraph(), [{ id: "seed", score: 10 }], {
      ...base,
      decay: 0,
      minScore: 0.0001,
    });
    // decay=0 zeroes every expanded node; only the seed survives.
    expect(withDecay.map((h) => h.id)).toEqual(["seed"]);

    const withMin = pprSearch(typedGraph(), [{ id: "seed", score: 10 }], {
      ...base,
      decay: 0.5,
      minScore: 6,
    });
    expect(withMin.map((h) => h.id)).toEqual(["seed"]);

    const oneHop = pprSearch(typedGraph(), [{ id: "seed", score: 10 }], { ...base, hop: 1 });
    expect(oneHop.map((h) => h.id).sort()).toEqual(["a", "b", "seed"]);
  });

  it("anchors multi-seed scores to maxSeed so hop-1 never exceeds maxSeed*decay", () => {
    const g = new Graph({ multi: false, type: "directed" });
    for (const id of ["a", "b", "x", "y"]) g.addNode(id, { label: id });
    g.addEdge("a", "x", { weight: 1 });
    g.addEdge("b", "x", { weight: 1 });
    g.addEdge("x", "y", { weight: 1 });

    const hits = pprSearch(g, [{ id: "a", score: 10 }, { id: "b", score: 1 }], {
      hop: 2,
      decay: 0.5,
      minScore: 0,
    });
    const score = (id: string) => hits.find((h) => h.id === id)?.score ?? -1;
    expect(score("a")).toBe(10); // frozen seed
    expect(score("b")).toBe(1); // frozen seed
    expect(score("x")).toBeLessThanOrEqual(10 * 0.5);
    expect(score("y")).toBeLessThanOrEqual(10 * 0.5 * 0.5);
    expect(hits.find((h) => h.id === "x")?.hop).toBe(1);
  });

  it("reaches pages that only link *into* a seed (legacy BFS reachability)", () => {
    const incomingOnly = new Graph({ multi: false, type: "directed" });
    incomingOnly.addNode("seed", { label: "seed" });
    incomingOnly.addNode("incoming", { label: "incoming" });
    incomingOnly.addEdge("incoming", "seed", { weight: 1 });

    const hits = pprSearch(incomingOnly, [{ id: "seed", score: 5 }], {
      hop: 1,
      decay: 0.5,
      minScore: 0,
    });
    const incoming = hits.find((h) => h.id === "incoming");
    expect(incoming?.hop).toBe(1);
    expect(incoming?.score).toBeGreaterThan(0);
  });

  it("scores multiple seeds independently (no cross-component suppression)", () => {
    const g = new Graph({ multi: false, type: "directed" });
    for (const id of ["s1", "a", "s2", "b"]) g.addNode(id, { label: id });
    g.addEdge("s1", "a", { weight: 1 });
    g.addEdge("s2", "b", { weight: 1 });

    const hits = pprSearch(
      g,
      [
        { id: "s1", score: 10 },
        { id: "s2", score: 1 },
      ],
      { hop: 1, decay: 0.5, minScore: 0, damping: 0.85 },
    );
    const score = (id: string) => hits.find((h) => h.id === id)?.score ?? -1;
    // Each seed's layer is scaled by its own score, matching legacy BFS parity.
    expect(score("a")).toBeCloseTo(5);
    expect(score("b")).toBeCloseTo(0.5);
    expect(score("s1")).toBe(10);
    expect(score("s2")).toBe(1);
  });

  it("keeps a seed at its original score even when another seed reaches it", () => {
    const g = new Graph({ multi: false, type: "directed" });
    for (const id of ["s1", "s2", "a"]) g.addNode(id, { label: id });
    g.addEdge("s1", "s2", { weight: 1 });
    g.addEdge("s2", "a", { weight: 1 });

    const hits = pprSearch(
      g,
      [
        { id: "s1", score: 10 },
        { id: "s2", score: 1 },
      ],
      { hop: 2, decay: 0.5, minScore: 0, damping: 0.85 },
    );
    expect(hits.find((h) => h.id === "s2")).toMatchObject({ hop: 0, score: 1 });
  });

  it("falls back to the undirected BFS graph on an unusable graph", () => {
    const undirected = new Graph({ multi: false, type: "undirected" });
    undirected.addNode("a", { label: "a" });
    undirected.addNode("b", { label: "b" });
    undirected.addEdge("a", "b", { weight: 1 });

    const isolated = new Graph({ multi: false, type: "directed" });
    isolated.addNode("a", { label: "a" });

    const hits = pprSearch(isolated, [{ id: "a", score: 5 }], {
      hop: 1,
      decay: 0.5,
      minScore: 0,
      fallbackGraph: undirected,
    });
    expect(hits.map((h) => h.id).sort()).toEqual(["a", "b"]);
    expect(hits.find((h) => h.id === "b")?.score).toBe(2.5);
  });

  it("does not throw when the BFS fallback itself throws", () => {
    const broken = new Graph({ multi: false, type: "directed" });
    broken.addNode("a", { label: "a" });
    const boom = (): never => {
      throw new Error("graph unavailable");
    };
    broken.outNeighbors = boom as unknown as typeof broken.outNeighbors;
    broken.neighbors = boom as unknown as typeof broken.neighbors;

    expect(() =>
      pprSearch(broken, [{ id: "a", score: 1 }], {
        hop: 1,
        decay: 0.5,
        minScore: 0,
        fallbackGraph: broken,
      }),
    ).not.toThrow();
    expect(
      pprSearch(broken, [{ id: "a", score: 1 }], {
        hop: 1,
        decay: 0.5,
        minScore: 0,
        fallbackGraph: broken,
      }),
    ).toEqual([]);
  });

  it("keeps BFS behaviour intact and does not mutate input seeds", () => {
    const g = typedGraph();
    const seeds = [{ id: "seed", score: 3 }];
    const bfs = graphMultiHopSearch(g, seeds, { hop: 1, decay: 0.5, minScore: 0 });
    expect(bfs.map((h) => h.id).sort()).toEqual(["a", "b", "seed"]);
    expect(seeds).toEqual([{ id: "seed", score: 3 }]);
  });
});
describe("pprWithBfsFloor", () => {
  it("falls back to BFS order when PPR drops a BFS top-K node", () => {
    const pprHits = [
      { id: "seed", score: 10, hop: 0 },
      { id: "ppr-only", score: 4, hop: 2 },
    ];
    const bfsHits = [
      { id: "seed", score: 10, hop: 0 },
      { id: "bfs-target", score: 5, hop: 2 },
    ];
    expect(pprWithBfsFloor(pprHits, bfsHits)).toBe(bfsHits);
  });

  it("keeps PPR ordering when it covers all BFS top-K nodes", () => {
    const pprHits = [
      { id: "seed", score: 10, hop: 0 },
      { id: "bfs-target", score: 6, hop: 2 },
    ];
    const bfsHits = [
      { id: "seed", score: 10, hop: 0 },
      { id: "bfs-target", score: 5, hop: 2 },
    ];
    expect(pprWithBfsFloor(pprHits, bfsHits)).toBe(pprHits);
  });
});

describe("rerankPprWithQuery", () => {
  it("promotes a query-relevant two-hop page above generic one-hop neighbours", () => {
    const bfsHits = [
      { id: "seed", score: 20, hop: 0 },
      { id: "generic", score: 10, hop: 1 },
      { id: "target", score: 5, hop: 2 },
    ];
    const pprHits = [
      { id: "seed", score: 20, hop: 0 },
      { id: "generic", score: 10, hop: 1 },
      { id: "target", score: 4, hop: 2 },
    ];
    const relevance = new Map([
      ["seed", 1],
      ["generic", 0],
      ["target", 1],
    ]);
    const out = rerankPprWithQuery(bfsHits, pprHits, relevance, 10);
    expect(out.map((h) => h.id)).toEqual(["seed", "target", "generic"]);
  });

  it("keeps the BFS candidate set (no recall regression)", () => {
    const bfsHits = [
      { id: "a", score: 10, hop: 0 },
      { id: "b", score: 5, hop: 2 },
    ];
    const out = rerankPprWithQuery(bfsHits, [], new Map(), 10);
    expect(out.map((h) => h.id).sort()).toEqual(["a", "b"]);
  });
});
