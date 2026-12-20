import Graph from "graphology";
import { describe, expect, it } from "vitest";
import { graphMultiHopSearch, pprSearch } from "../graph-search.js";

function typedGraph(): Graph {
  const g = new Graph({ multi: false, type: "directed" });
  for (const id of ["seed", "l1", "l2", "l3", "l4", "hub", "far"]) {
    g.addNode(id, { label: id });
  }
  // Four outgoing wiki paths converge on `hub`: PPR should rank `hub` above
  // any single-path branch because it receives mass from all of them.
  for (const id of ["l1", "l2", "l3", "l4"]) {
    g.addEdge("seed", id, { weight: 1, kind: "wikilink" });
    g.addEdge(id, "hub", { weight: 1, kind: "uses" });
  }
  g.addEdge("hub", "far", { weight: 1, kind: "related" });
  return g;
}

describe("pprSearch", () => {
  it("ranks a node reached through multiple entity edges above single-path nodes", () => {
    const hits = pprSearch(typedGraph(), [{ id: "seed", score: 10 }], {
      hop: 3,
      decay: 1,
      minScore: 0,
      damping: 0.85,
    });
    const score = (id: string) => hits.find((h) => h.id === id)?.score ?? -1;

    expect(score("hub")).toBeGreaterThan(score("l1"));
    expect(score("hub")).toBeGreaterThan(score("l2"));
    expect(score("far")).toBeGreaterThan(0);
    // Seeds stay at hop 0 and keep their original score.
    expect(hits.find((h) => h.id === "seed")).toMatchObject({ hop: 0, score: 10 });
    expect(hits.find((h) => h.id === "hub")?.hop).toBe(2);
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

    const withMin = pprSearch(typedGraph(), [{ id: "seed", score: 10 }], { ...base, minScore: 5 });
    expect(withMin.map((h) => h.id)).toEqual(["seed"]);

    const oneHop = pprSearch(typedGraph(), [{ id: "seed", score: 10 }], { ...base, hop: 1 });
    expect(oneHop.map((h) => h.id).sort()).toEqual(["l1", "l2", "l3", "l4", "seed"]);
  });

  it("falls back to the undirected BFS graph on an unusable graph", () => {
    const undirected = new Graph({ multi: false, type: "undirected" });
    undirected.addNode("a", { label: "a" });
    undirected.addNode("b", { label: "b" });
    undirected.addEdge("a", "b", { weight: 1 });

    const incomingOnly = new Graph({ multi: false, type: "directed" });
    incomingOnly.addNode("a", { label: "a" });
    incomingOnly.addNode("b", { label: "b" });
    incomingOnly.addEdge("b", "a", { weight: 1 }); // a cannot reach b

    const hits = pprSearch(incomingOnly, [{ id: "a", score: 5 }], {
      hop: 1,
      decay: 0.5,
      minScore: 0,
      fallbackGraph: undirected,
    });
    expect(hits.map((h) => h.id).sort()).toEqual(["a", "b"]);
    expect(hits.find((h) => h.id === "b")?.score).toBe(2.5);
  });

  it("keeps BFS behaviour intact and does not mutate input seeds", () => {
    const g = typedGraph();
    const seeds = [{ id: "seed", score: 3 }];
    const bfs = graphMultiHopSearch(g, seeds, { hop: 1, decay: 0.5, minScore: 0 });
    expect(bfs.map((h) => h.id).sort()).toEqual(["l1", "l2", "l3", "l4", "seed"]);
    expect(seeds).toEqual([{ id: "seed", score: 3 }]);
  });
});