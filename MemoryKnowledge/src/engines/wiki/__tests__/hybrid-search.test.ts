import { describe, expect, it } from "vitest";
import {
  RRF_K,
  lexicalChunkScore,
  makeQuote,
  pickEvidence,
  rrfFuse,
  rrfFuseWeighted,
  vectorRankPages,
  vectorRankChunks,
  mapChunkHitsToPages,
  type SourceVectorDoc,
  type ChunkDoc,
  type VectorDoc,
} from "../hybrid-search.js";

function doc(
  page: string,
  vec: number[],
  overrides: Partial<ChunkDoc> = {},
): VectorDoc {
  return {
    page_id: page,
    source_file: `${page}.md`,
    chunk_index: 0,
    start_line: 1,
    end_line: 3,
    text: overrides.text ?? `${page} text`,
    vec: Float32Array.from(vec),
    ...overrides,
  };
}

describe("rrfFuse", () => {
  it("scores by reciprocal rank and rewards agreement", () => {
    const scores = rrfFuse([
      ["a", "b", "c"],
      ["b", "a"],
    ]);
    expect(scores.get("a")).toBeCloseTo(1 / (RRF_K + 1) + 1 / (RRF_K + 2), 10);
    expect(scores.get("b")).toBeCloseTo(1 / (RRF_K + 2) + 1 / (RRF_K + 1), 10);
    expect(scores.get("a")).toBeGreaterThan(scores.get("c")!);
  });

  it("dedupes duplicate ids inside one ranking and ignores empty lists", () => {
    const scores = rrfFuse([["a", "a", "b"], []]);
    expect(scores.get("a")).toBeCloseTo(1 / (RRF_K + 1), 10);
    expect(scores.get("b")).toBeCloseTo(1 / (RRF_K + 2), 10);
    expect(scores.size).toBe(2);
  });
});

describe("vectorRankPages", () => {
  it("collapses chunks to the best page hit and drops non-positive similarity", () => {
    const docs = [
      doc("alpha", [0.9, 0.1]),
      doc("alpha", [0.5, 0.5], { chunk_index: 1 }),
      doc("beta", [0.1, 0.9]),
      doc("negative", [-1, 0]),
      doc("wrong-dim", [1]),
    ];
    const hits = vectorRankPages(docs, Float32Array.from([1, 0]), 10);
    expect(hits.map((h) => h.id)).toEqual(["alpha", "beta"]);
    expect(hits[0].chunk.chunk_index).toBe(0);
  });

  it("respects topK", () => {
    const docs = [doc("a", [1, 0]), doc("b", [0.8, 0.2]), doc("c", [0.5, 0.5])];
    expect(vectorRankPages(docs, Float32Array.from([1, 0]), 2)).toHaveLength(2);
  });
});

describe("evidence", () => {
  const chunks: ChunkDoc[] = [
    {
      page_id: "concepts/cache",
      source_file: "cache.md",
      chunk_index: 0,
      start_line: 1,
      end_line: 4,
      text: "## Overview\nA cache stores hot data.",
    },
    {
      page_id: "concepts/cache",
      source_file: "cache.md",
      chunk_index: 1,
      start_line: 10,
      end_line: 14,
      text: "## Eviction\nLRU evicts the least recently used entries.",
    },
  ];

  it("ranks chunks lexically when no embedding is configured and returns line ranges", () => {
    const ev = pickEvidence(chunks, ["lru", "eviction"]);
    expect(ev).toHaveLength(2);
    expect(ev[0].file).toBe("cache.md");
    expect(ev[0].start_line).toBe(10);
    expect(ev[0].end_line).toBe(14);
    expect(ev[0].quote).toContain("LRU");
  });

  it("uses cosine when a query vector + chunk vectors are available", () => {
    const vectors = new Map([
      ["concepts/cache\u0000cache.md\u00000", Float32Array.from([1, 0])],
      ["concepts/cache\u0000cache.md\u00001", Float32Array.from([0, 1])],
    ]);
    const ev = pickEvidence(chunks, ["lru"], {
      queryVec: Float32Array.from([0, 1]),
      vectors,
    });
    expect(ev[0].start_line).toBe(10);
  });

  it("produces a bounded query-centred exact substring quote", () => {
    const text = `${"x".repeat(300)} NEEDLE ${"y".repeat(300)}`;
    const quote = makeQuote(text, ["needle"], 120);
    expect(quote).toContain("NEEDLE");
    expect(quote.length).toBeLessThanOrEqual(120);
    // No synthetic ellipsis: the quote must be an exact substring of the chunk
    // so its line range can be computed precisely.
    expect(text.includes(quote)).toBe(true);
    expect(quote.startsWith("…")).toBe(false);
  });

  it("reports quote line range distinct from the wider chunk range", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1} ${"z".repeat(30)}`);
    lines[19] = "line 20 NEEDLE here";
    const text = lines.join("\n");
    const chunks: ChunkDoc[] = [
      {
        page_id: "concepts/cache",
        source_file: "cache.md",
        chunk_index: 0,
        start_line: 5,
        end_line: 30,
        text,
      },
    ];
    const ev = pickEvidence(chunks, ["needle"]);
    expect(ev).toHaveLength(1);
    expect(ev[0].start_line).toBe(5);
    expect(ev[0].end_line).toBe(30);
    expect(ev[0].quote).toContain("NEEDLE");
    expect(text.includes(ev[0].quote)).toBe(true);
    const at = text.indexOf(ev[0].quote);
    const before = text.slice(0, at).split("\n").length - 1;
    const within = ev[0].quote.split("\n").length - 1;
    expect(ev[0].quote_start_line).toBe(5 + before);
    expect(ev[0].quote_end_line).toBe(5 + before + within);
    // The quote range is narrower than the chunk it came from.
    expect(ev[0].quote_start_line).toBeGreaterThan(5);
  });

  it("scores distinct token overlap", () => {
    expect(lexicalChunkScore("redis cache redis", ["redis", "cache", "redis"])).toBe(2);
  });
});

describe("weighted RRF", () => {
  it("keeps strong BM25 hits above vector-only pages", () => {
    const bm25 = ["b1", "b2", "b3", "b4", "b5"];
    const vector = ["v1", "v2", "v3", "v4", "v5"];
    const scores = rrfFuseWeighted([
      { ids: bm25, weight: 100 },
      { ids: vector, weight: 1 },
    ]);
    const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    expect(ranked.slice(0, 5)).toEqual(bm25);
  });
});

describe("unique chunk vector mapping", () => {
  it("scores each source chunk once and caps pages per chunk by query relevance", () => {
    const docs: SourceVectorDoc[] = [
      {
        source_file: "doc.md",
        chunk_index: 0,
        start_line: 1,
        end_line: 2,
        text: "shared chunk",
        page_ids: ["p1", "p2", "p3", "p4", "p5"],
        vec: Float32Array.from([1, 0]),
      },
    ];
    const chunks = vectorRankChunks(docs, Float32Array.from([1, 0]), 10);
    expect(chunks).toHaveLength(1);

    const meta = new Map([
      ["p1", { title: "Alpha cache", snippet: "cache" }],
      ["p2", { title: "Beta", snippet: "other" }],
      ["p3", { title: "Gamma cache", snippet: "cache" }],
      ["p4", { title: "Delta", snippet: "other" }],
      ["p5", { title: "Epsilon", snippet: "other" }],
    ]);
    const pages = mapChunkHitsToPages(chunks, ["cache"], meta, 10, 2);
    expect(pages.map((p) => p.id).sort()).toEqual(["p1", "p3"]);
    expect(pages.every((p) => p.score > 0)).toBe(true);
  });
});
