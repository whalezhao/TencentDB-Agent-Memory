import Graph from "graphology";
import { describe, expect, it } from "vitest";
import {
  buildEntityGraphEdges,
  entityNodeId,
  entityPprSearch,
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
