import Graph from "graphology";
import { describe, expect, it } from "vitest";
import {
  buildEntityGraphEdges,
  collectEntityDepth1Pages,
  entityNodeId,
  entityPprSearch,
  fuseEntityPprRanked,
  fuseEntityPprWithPagePpr,
  fuseEntityVectorSeeds,
  matchEntityNodesByQuery,
  rankEntityPprWithBfs,
} from "../entity-graph.js";
import type { WikiPage } from "../types.js";
import type { ChunkExtraction } from "../ingest-v2/index.js";

function page(id: string, title: string, content: string): WikiPage {
  return { id, title, type: "concept", path: `wiki/${id}.md`, relPath: `${id}.md`, content, sources: [], links: [] };
}

const pages = [
  page("concepts/alpha", "Alpha", "Alpha is configured by SharedWidget."),
  page("concepts/beta", "Beta", "Beta also uses SharedWidget for routing."),
  page("concepts/gamma", "Gamma", "Gamma has nothing related."),
];

const extractions: ChunkExtraction[] = [
  {
    sourceFile: "src.md",
    chunkIndex: 0,
    sourceChunk: "src.md#0",
    entities: [{ name: "SharedWidget", type: "component", aliases: ["SW"] }],
    relations: [{ source: "Alpha", target: "SharedWidget", label: "uses", kind: "uses" }],
  },
];

describe("entity graph", () => {
  it("emits synthetic entity mention edges while keeping public page ids intact", () => {
    const edges = buildEntityGraphEdges(pages, extractions);
    const eid = entityNodeId("SharedWidget");
    const mentions = edges.filter((e) => e.kind === "mention");
    expect(mentions.some((e) => e.source_id === "concepts/alpha" && e.target_id === eid)).toBe(true);
    expect(mentions.some((e) => e.source_id === "concepts/beta" && e.target_id === eid)).toBe(true);
    expect(mentions.some((e) => e.source_id === "concepts/gamma")).toBe(false);
    // Relation endpoint that resolves to a page stays page→entity synthetic.
    expect(edges.some((e) => e.target_id === eid && e.label === "uses")).toBe(true);
  });

  it("attributes mention edges to the page's actual source and dedupes page→entity edges", () => {
    const paged = [
      { ...page("concepts/alpha", "Alpha", "Alpha uses SharedWidget."), sources: ["a.md"] },
      { ...page("concepts/beta", "Beta", "Beta uses SharedWidget."), sources: ["b.md"] },
    ];
    const extractions: ChunkExtraction[] = [
      {
        sourceFile: "b.md",
        chunkIndex: 0,
        sourceChunk: "b.md#0",
        entities: [{ name: "SharedWidget", type: "component", aliases: [] }],
        relations: [],
      },
      {
        sourceFile: "a.md",
        chunkIndex: 3,
        sourceChunk: "a.md#3",
        entities: [{ name: "SharedWidget", type: "component", aliases: [] }],
        relations: [],
      },
    ];
    const edges = buildEntityGraphEdges(paged, extractions);
    const eid = entityNodeId("SharedWidget");
    const alpha = edges.filter((e) => e.kind === "mention" && e.source_id === "concepts/alpha" && e.target_id === eid);
    const beta = edges.filter((e) => e.kind === "mention" && e.source_id === "concepts/beta" && e.target_id === eid);
    expect(alpha).toHaveLength(1);
    expect(alpha[0]).toMatchObject({ source_file: "a.md", source_chunk: "a.md#3" });
    expect(beta).toHaveLength(1);
    expect(beta[0]).toMatchObject({ source_file: "b.md", source_chunk: "b.md#0" });
  });

  it("picks the page source that extracted the entity and never fabricates a #0 chunk", () => {
    const paged = [
      { ...page("concepts/alpha", "Alpha", "Alpha uses SharedWidget."), sources: ["b.md", "a.md"] },
      { ...page("concepts/gamma", "Gamma", "Gamma mentions SharedWidget."), sources: ["missing.md"] },
    ];
    const extractions: ChunkExtraction[] = [
      {
        sourceFile: "b.md",
        chunkIndex: 0,
        sourceChunk: "b.md#0",
        entities: [{ name: "OtherThing", type: "component", aliases: [] }],
        relations: [],
      },
      {
        sourceFile: "a.md",
        chunkIndex: 2,
        sourceChunk: "a.md#2",
        entities: [{ name: "SharedWidget", type: "component", aliases: [] }],
        relations: [],
      },
    ];
    const edges = buildEntityGraphEdges(paged, extractions);
    const eid = entityNodeId("SharedWidget");
    const alpha = edges.find(
      (e) => e.kind === "mention" && e.source_id === "concepts/alpha" && e.target_id === eid,
    );
    expect(alpha).toMatchObject({ source_file: "a.md", source_chunk: "a.md#2" });
    const gamma = edges.find(
      (e) => e.kind === "mention" && e.source_id === "concepts/gamma" && e.target_id === eid,
    );
    // No page source extracted the entity: attribute to the real discovery chunk.
    expect(gamma).toMatchObject({ source_file: "a.md", source_chunk: "a.md#2" });
    expect(edges.some((e) => e.source_chunk.endsWith("#0") && e.source_file === "missing.md")).toBe(false);
  });

  it("projects entity-level PPR mass to pages that share an entity path", () => {
    const g = new Graph({ multi: false, type: "directed" });
    for (const p of pages) g.addNode(p.id, { label: p.title });
    const eid = entityNodeId("SharedWidget");
    g.addNode(eid, { label: "SharedWidget", entity: true });
    g.addEdge("concepts/alpha", eid, { weight: 1, kind: "mention" });
    g.addEdge("concepts/beta", eid, { weight: 1, kind: "mention" });
    const pageIds = new Set(pages.map((p) => p.id));
    const hits = entityPprSearch(g, [{ id: "concepts/alpha", score: 10 }], {
      hop: 2,
      decay: 0.5,
      minScore: 0.01,
      pageIds,
      noFallback: true,
    });
    expect(hits[0]).toMatchObject({ id: "concepts/alpha", hop: 0, score: 10 });
    const beta = hits.find((h) => h.id === "concepts/beta");
    expect(beta).toBeDefined();
    expect(beta!.hop).toBe(2);
    expect(beta!.score).toBeGreaterThan(0);
    // Synthetic entity nodes are never emitted as page hits.
    expect(hits.some((h) => h.id.startsWith("entity:"))).toBe(false);
  });

  it("returns empty (caller falls back to BFS) when entity graph is unusable", () => {
    const g = new Graph({ multi: false, type: "directed" });
    g.addNode("concepts/alpha");
    const hits = entityPprSearch(g, [{ id: "concepts/alpha", score: 10 }], {
      hop: 2,
      decay: 0.5,
      minScore: 0,
      pageIds: new Set(["concepts/alpha"]),
      noFallback: true,
    });
    expect(hits).toEqual([]);
  });

  it("still scores seeds when every reached node is already a seed", () => {
    const g = new Graph({ multi: false, type: "directed" });
    g.addNode("concepts/alpha");
    g.addNode("concepts/beta");
    g.addNode("entity:widget");
    g.addDirectedEdgeWithKey("e1", "concepts/alpha", "entity:widget", { weight: 1 });
    g.addDirectedEdgeWithKey("e2", "concepts/beta", "entity:widget", { weight: 1 });
    const hits = entityPprSearch(
      g,
      [
        { id: "concepts/alpha", score: 1 },
        { id: "concepts/beta", score: 0.8 },
      ],
      {
        hop: 2,
        decay: 0.8,
        minScore: 0.01,
        pageIds: new Set(["concepts/alpha", "concepts/beta"]),
        noFallback: true,
      },
    );
    expect(hits.map((h) => h.id)).toContain("concepts/beta");
  });

  it("ranks entity-PPR discoveries into top-K while keeping page-PPR as fallback", () => {
    const pagePpr = [
      { id: "a", score: 10, hop: 0 },
      { id: "b", score: 5, hop: 1 },
    ];
    const entityPpr = [
      { id: "a", score: 10, hop: 0 },
      { id: "c", score: 8, hop: 2 },
    ];
    expect(fuseEntityPprRanked(pagePpr, entityPpr, 2).map((h) => h.id)).toEqual(["a", "c"]);
    expect(fuseEntityPprRanked(pagePpr, [], 5)).toEqual(pagePpr);
  });

  it("treats page-PPR results as a strict floor and appends only entity-PPR extras", () => {
    const pagePpr = [
      { id: "a", score: 10, hop: 0 },
      { id: "b", score: 5, hop: 1 },
      { id: "c", score: 4, hop: 1 },
    ];
    const entityPpr = [
      { id: "c", score: 99, hop: 2 },
      { id: "d", score: 3, hop: 2 },
      { id: "e", score: 2, hop: 2 },
    ];
    // Page-PPR order and scores are never promoted/demoted by entity-PPR.
    expect(fuseEntityPprWithPagePpr(pagePpr, entityPpr, 4)).toEqual([
      pagePpr[0],
      pagePpr[1],
      pagePpr[2],
      entityPpr[1],
    ]);
    // Full page-PPR top-K (>= limit) ignores entity-PPR entirely.
    expect(fuseEntityPprWithPagePpr(pagePpr, entityPpr, 2)).toEqual(pagePpr.slice(0, 2));
    expect(fuseEntityPprWithPagePpr(pagePpr, entityPpr, 0)).toEqual([]);
  });

  it("matches entity nodes lexically for CJK and latin query keywords without embeddings", () => {
    const g = new Graph({ multi: false, type: "directed" });
    g.addNode("concepts/alpha", { label: "Alpha" });
    g.addNode("entity:redis-cluster", { label: "Redis Cluster", entity: true });
    g.addNode("entity:主从复制", { label: "主从复制", entity: true });
    g.addNode("entity:kafka", { label: "Kafka", entity: true });

    const latin = matchEntityNodesByQuery(g, "how does Redis Cluster failover work");
    expect(latin).toHaveLength(1);
    expect(latin[0].nodeId).toBe("entity:redis-cluster");

    const cjk = matchEntityNodesByQuery(g, "Redis Cluster 主从复制怎么配置");
    expect(cjk.map((h) => h.nodeId)).toContain("entity:主从复制");
    expect(cjk.map((h) => h.nodeId)).toContain("entity:redis-cluster");
    // Partial entity name overlap is not an exact lexical match.
    const partial = matchEntityNodesByQuery(g, "Redis 主从复制怎么配置");
    expect(partial.map((h) => h.nodeId)).toEqual(["entity:主从复制"]);

    const misses = matchEntityNodesByQuery(g, "completely unrelated question");
    expect(misses).toEqual([]);
    expect(matchEntityNodesByQuery(g, "")).toEqual([]);
  });

  it("scales lexical entity seeds with page seeds and preserves page seeds", () => {
    const g = new Graph({ multi: false, type: "directed" });
    g.addNode("concepts/alpha", { label: "Alpha" });
    g.addNode("entity:sharedwidget", { label: "SharedWidget", entity: true });
    const matches = matchEntityNodesByQuery(g, "SharedWidget configuration");
    expect(matches).toHaveLength(1);
    const fused = fuseEntityVectorSeeds(
      [
        { id: "concepts/alpha", score: 10 },
        { id: "concepts/beta", score: 5 },
      ],
      matches,
      { topK: 8, weight: 0.8 },
    );
    expect(fused.find((s) => s.id === "concepts/alpha")?.score).toBe(10);
    expect(fused.find((s) => s.id === "concepts/beta")?.score).toBe(5);
    const entitySeed = fused.find((s) => s.id === "entity:sharedwidget");
    expect(entitySeed).toBeDefined();
    expect(entitySeed!.score).toBeLessThanOrEqual(8);
    expect(entitySeed!.score).toBeGreaterThan(0);
    // No matches returns page seeds unchanged.
    const plain = fuseEntityVectorSeeds([{ id: "concepts/alpha", score: 10 }], [], { topK: 8, weight: 0.8 });
    expect(plain).toEqual([{ id: "concepts/alpha", score: 10 }]);
  });

  it("boosts query-relevant low-PPR entity candidates without overtaking high-PPR pages", () => {
    const pagePpr = [
      { id: "a", score: 10, hop: 0 },
      { id: "b", score: 5, hop: 1 },
    ];
    const entityPpr = [
      { id: "a", score: 10, hop: 0 },
      { id: "c", score: 4, hop: 2 },
    ];
    const relevance = new Map([
      ["a", 0],
      ["b", 0],
      ["c", 2],
    ]);
    const boosted = fuseEntityPprRanked(pagePpr, entityPpr, 3, {
      relevance,
      relevanceScale: 10,
    });
    expect(boosted[0].id).toBe("a");
    expect(boosted.find((h) => h.id === "c")!.score).toBeLessThanOrEqual(10);
    expect(boosted.find((h) => h.id === "c")!.score).toBeGreaterThan(4);
    // Without relevance options the legacy merge order/scores are unchanged.
    expect(fuseEntityPprRanked(pagePpr, entityPpr, 3)).toEqual([
      { id: "a", score: 10, hop: 0 },
      { id: "b", score: 5, hop: 1 },
      { id: "c", score: 4, hop: 2 },
    ]);
  });

  it("fuses entity seeds with configurable weight, topK and page seed weight", () => {
    const pages = [
      { id: "p1", score: 10 },
      { id: "p2", score: 5 },
    ];
    const hits = [
      { kind: "entity" as const, nodeId: "entity:a", score: 0.9 },
      { kind: "triple" as const, nodeId: "entity:b", relatedNodeId: "entity:c", score: 0.45 },
      { kind: "entity" as const, nodeId: "entity:d", score: 0.2 },
    ];
    const out = fuseEntityVectorSeeds(pages, hits, { topK: 2, weight: 0.5, pageWeight: 0.5 });
    const m = new Map(out.map((s) => [s.id, s.score]));
    expect(m.get("p1")).toBe(5);
    expect(m.get("p2")).toBe(2.5);
    expect(m.get("entity:a")).toBeCloseTo(5, 5);
    expect(m.get("entity:b")).toBeCloseTo(2.5, 5);
    expect(m.get("entity:c")).toBeCloseTo(2.5, 5);
    expect(m.has("entity:d")).toBe(false);

    const entityOnly = fuseEntityVectorSeeds(pages, hits, { topK: 1, weight: 1, pageWeight: 0 });
    expect(entityOnly.map((s) => s.id)).toEqual(["entity:a"]);
    expect(entityOnly[0].score).toBeCloseTo(10, 5);

    // Secondary vector-seed group has an independent weight; default/zero
    // weight leaves page + lexical seeds untouched.
    const vectorHits = [
      { kind: "entity" as const, nodeId: "entity:v1", score: 0.8 },
      { kind: "entity" as const, nodeId: "entity:v2", score: 0.4 },
    ];
    const lexicalHits = [{ kind: "entity" as const, nodeId: "entity:l1", score: 0.6 }];
    const withVector = fuseEntityVectorSeeds(pages, lexicalHits, {
      topK: 2,
      weight: 0.8,
      extraHits: vectorHits,
      extraWeight: 0.25,
    });
    const wm = new Map(withVector.map((s) => [s.id, s.score]));
    expect(wm.get("entity:l1")).toBeCloseTo(8, 5);
    expect(wm.get("entity:v1")).toBeCloseTo(2.5, 5);
    expect(wm.get("entity:v2")).toBeCloseTo(1.25, 5);
    const withoutVector = fuseEntityVectorSeeds(pages, lexicalHits, {
      topK: 2,
      weight: 0.8,
      extraHits: vectorHits,
      extraWeight: 0,
    });
    expect(withoutVector.some((s) => s.id.startsWith("entity:v"))).toBe(false);
  });

  it("collects depth-1 pages adjacent to query entities in either direction", () => {
    const g = new Graph({ multi: false, type: "directed" });
    g.addNode("concepts/alpha");
    g.addNode("concepts/beta");
    g.addNode("concepts/gamma");
    g.addNode("entity:widget", { entity: true });
    g.addNode("entity:other", { entity: true });
    g.addDirectedEdgeWithKey("e1", "concepts/alpha", "entity:widget", { weight: 1 });
    g.addDirectedEdgeWithKey("e2", "entity:widget", "concepts/beta", { weight: 1 });
    g.addDirectedEdgeWithKey("e3", "concepts/gamma", "entity:other", { weight: 1 });
    const pages = collectEntityDepth1Pages(
      g,
      ["entity:widget", "entity:missing"],
      new Set(["concepts/alpha", "concepts/beta", "concepts/gamma"]),
    );
    expect([...pages].sort()).toEqual(["concepts/alpha", "concepts/beta"]);
  });

  it("boosts depth-1 candidates by a bounded small amount without overtaking high-PPR pages", () => {
    const pagePpr = [
      { id: "a", score: 10, hop: 0 },
      { id: "b", score: 5, hop: 1 },
    ];
    const entityPpr = [
      { id: "a", score: 10, hop: 0 },
      { id: "d", score: 9, hop: 1 },
      { id: "c", score: 2, hop: 2 },
    ];
    const out = fuseEntityPprRanked(pagePpr, entityPpr, 5, {
      depth1BoostIds: new Set(["b", "c"]),
    });
    const byId = new Map(out.map((h) => [h.id, h]));
    expect(byId.get("b")!.score).toBeGreaterThan(5);
    expect(byId.get("c")!.score).toBeGreaterThan(2);
    expect(byId.get("b")!.score).toBeLessThan(9);
    expect(byId.get("c")!.score).toBeLessThan(9);
    expect(byId.get("a")!.score).toBe(10);
    expect(byId.get("d")!.score).toBe(9);
    expect(out[0].id).toBe("a");
    // Explicit boost is scaled and still capped at the strongest base score.
    const strong = fuseEntityPprRanked(pagePpr, entityPpr, 5, {
      depth1BoostIds: new Set(["c"]),
      depth1BoostScale: 100,
    });
    expect(strong.find((h) => h.id === "c")!.score).toBeLessThanOrEqual(10);
  });

  it("keeps BFS candidates in the union and boosts query-relevant pages", () => {
    const bfs = [
      { id: "a", score: 10, hop: 0 },
      { id: "b", score: 5, hop: 1 },
    ];
    const ppr = [{ id: "c", score: 4, hop: 2 }];
    const out = rankEntityPprWithBfs(bfs, ppr, new Map([["c", 1], ["a", 0]]), 10);
    expect(out.map((h) => h.id)).toContain("a");
    expect(out.map((h) => h.id)).toContain("b");
    expect(out.map((h) => h.id)).toContain("c");
    expect(out[0].id).toBe("c");
  });

  it("uses seed index as tie-breaker when all decayed candidates tie at score 0", () => {
    const pagePpr = [
      { id: "concepts/zeta", score: 0, hop: 0 },
      { id: "concepts/alpha", score: 0, hop: 0 },
    ];
    const entityPpr = [
      { id: "concepts/zeta", score: 0, hop: 0 },
      { id: "concepts/alpha", score: 0, hop: 0 },
    ];
    const out = fuseEntityPprRanked(pagePpr, entityPpr, 5, {
      seedOrder: ["concepts/zeta", "concepts/alpha"],
    });
    expect(out.map((h) => h.id)).toEqual(["concepts/zeta", "concepts/alpha"]);
  });
});
