import { describe, expect, it } from "vitest";
import {
  DEFAULT_MULTIHOP_WEIGHTS,
  collectMultiHopCandidates,
  isAuxiliaryMultiHopPage,
  multiHopSearch,
  type MultiHopPageInfo,
  type MultiHopSearchOptions,
} from "../multihop.js";

const pages: Record<string, MultiHopPageInfo> = {
  "concepts/seed": { id: "concepts/seed", title: "Seed Page", type: "concept", snippet: "seed snippet" },
  "concepts/bridge": {
    id: "concepts/bridge",
    title: "Bridge Page",
    type: "entity",
    snippet: "bridge description text",
  },
  "concepts/target": {
    id: "concepts/target",
    title: "Target Concept",
    type: "concept",
    snippet: "target concept description with useful details",
  },
  "concepts/other": { id: "concepts/other", title: "Other Concept", type: "concept", snippet: "other" },
  "concepts/hub": { id: "concepts/hub", title: "Hub Concept", type: "concept", snippet: "hub" },
  "entities/hubentity": { id: "entities/hubentity", title: "Hub Entity", type: "entity", snippet: "" },
  index: { id: "index", title: "Index", type: "index", relPath: "wiki/index.md" },
  "sources/src": { id: "sources/src", title: "Source", type: "source", relPath: "wiki/sources/src.md" },
  "other/mirror": { id: "other/mirror", title: "Mirror", type: "other", relPath: "wiki/other/mirror.md" },
};

function graph(): Map<string, Set<string>> {
  return new Map([
    ["concepts/seed", new Set(["concepts/bridge", "concepts/hub"])],
    [
      "concepts/bridge",
      new Set([
        "concepts/target",
        "concepts/other",
        "index",
        "sources/src",
        "other/mirror",
      ]),
    ],
    ["concepts/hub", new Set(["concepts/other", "entities/hubentity"])],
    ["concepts/other", new Set(["concepts/target"])],
  ]);
}

function mentions(): Map<string, Set<string>> {
  return new Map([
    ["concepts/seed", new Set(["entity:shared", "entity:seed-only"])],
    ["concepts/target", new Set(["entity:shared"])],
    ["concepts/other", new Set(["entity:a", "entity:b", "entity:c"])],
    ["concepts/hub", new Set(["entity:a", "entity:b", "entity:c", "entity:d"])],
  ]);
}

function baseOpts(overrides: Partial<MultiHopSearchOptions> = {}): MultiHopSearchOptions {
  const adj = graph();
  const mentionMap = mentions();
  return {
    seeds: [{ id: "concepts/seed", score: 10 }],
    outAdj: adj,
    inDegree: (id) => {
      let n = 0;
      for (const targets of adj.values()) if (targets.has(id)) n++;
      return n;
    },
    outDegree: (id) => adj.get(id)?.size ?? 0,
    getPage: (id) => pages[id],
    getMentionEntities: (id) => mentionMap.get(id),
    limit: 10,
    minScore: 0.01,
    seedK: 20,
    maxHop: 2,
    structuralFilter: true,
    ...overrides,
  };
}

describe("multi-hop local retrieval", () => {
  it("ranks two-hop concept neighbours using recognition features and reports hop/via", () => {
    const hits = multiHopSearch(baseOpts());
    expect(hits[0]?.id).toBe("concepts/target");
    expect(hits[0]?.hop).toBe(2);
    expect(hits[0]?.via).toBe("Bridge Page");
    expect(hits[0]?.score).toBeGreaterThan(0);
    expect(hits.some((h) => h.id === "concepts/seed" && h.hop === 0)).toBe(true);
  });

  it("filters structural, source and mirror pages by default, with an opt-out", () => {
    expect(isAuxiliaryMultiHopPage("index")).toBe(true);
    expect(isAuxiliaryMultiHopPage("concepts/index", { type: "concept" })).toBe(true);
    expect(isAuxiliaryMultiHopPage("sources/src", { type: "source" })).toBe(true);
    expect(isAuxiliaryMultiHopPage("other/mirror", { type: "other" })).toBe(true);
    expect(isAuxiliaryMultiHopPage("concepts/target", { type: "concept" })).toBe(false);

    const filtered = collectMultiHopCandidates(baseOpts());
    expect(filtered.map((c) => c.id)).not.toContain("index");
    expect(filtered.map((c) => c.id)).not.toContain("sources/src");
    expect(filtered.map((c) => c.id)).not.toContain("other/mirror");

    const unfiltered = collectMultiHopCandidates(baseOpts({ structuralFilter: false }));
    expect(unfiltered.map((c) => c.id)).toContain("index");
    expect(unfiltered.map((c) => c.id)).toContain("sources/src");
    expect(unfiltered.map((c) => c.id)).toContain("other/mirror");
  });

  it("respects maxHop, limit and minScore", () => {
    const oneHop = multiHopSearch(baseOpts({ maxHop: 1 }));
    expect(oneHop.some((h) => h.id === "concepts/target")).toBe(false);
    expect(oneHop.some((h) => h.id === "concepts/bridge")).toBe(true);

    const limited = multiHopSearch(baseOpts({ limit: 1 }));
    expect(limited).toHaveLength(1);
    const none = multiHopSearch(baseOpts({ minScore: 1e9 }));
    expect(none).toEqual([]);
  });

  it("is deterministic and handles empty seeds or missing pages", () => {
    const a = multiHopSearch(baseOpts());
    const b = multiHopSearch(baseOpts());
    expect(a).toEqual(b);
    expect(multiHopSearch(baseOpts({ seeds: [] }))).toEqual([]);
    expect(multiHopSearch(baseOpts({ getPage: () => undefined, seeds: [{ id: "missing", score: 1 }] }))).toEqual([]);
    expect(
      multiHopSearch(
        baseOpts({
          getPage: () => undefined,
          structuralFilter: false,
          seeds: [{ id: "missing", score: 1 }],
        }),
      ),
    ).toEqual([]);
  });

  it("exposes tunable weights with a concept/hop-aware default", () => {
    expect(DEFAULT_MULTIHOP_WEIGHTS.hop0).toBeLessThan(0);
    expect(DEFAULT_MULTIHOP_WEIGHTS.concept).toBeGreaterThan(0);
    expect(DEFAULT_MULTIHOP_WEIGHTS.entOverlapN).toBeGreaterThan(0);
    // Forcing hop-0 seeds to dominate changes the winner back to the seed.
    const seeded = multiHopSearch(
      baseOpts({
        weights: {
          ...DEFAULT_MULTIHOP_WEIGHTS,
          hop0: 10,
          seedRankInv: 10,
          bridgeScoreN: 0,
          concept: 0,
          entOverlapN: 0,
          titleLenN: 0,
          descLenN: 0,
          indN: 0,
          indLog: 0,
          entCountN: 0,
          bridgesN: 0,
        },
      }),
    );
    expect(seeded[0]?.id).toBe("concepts/seed");
    expect(seeded[0]?.hop).toBe(0);
  });
});
