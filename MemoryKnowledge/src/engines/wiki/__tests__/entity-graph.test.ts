import Graph from "graphology";
import { describe, expect, it } from "vitest";
import {
  buildEntityGraphEdges,
  entityNodeId,
  entityPprSearch,
  fuseEntityPprRanked,
  fuseEntityPprWithPagePpr,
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
});
