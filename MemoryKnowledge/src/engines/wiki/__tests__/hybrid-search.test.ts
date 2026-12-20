import { describe, expect, it } from "vitest";
import {
  RRF_K,
  lexicalChunkScore,
  makeQuote,
  pickEvidence,
  rrfFuse,
  vectorRankPages,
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

  it("produces a bounded query-centred quote", () => {
    const text = `${"x".repeat(300)} NEEDLE ${"y".repeat(300)}`;
    const quote = makeQuote(text, ["needle"], 120);
    expect(quote).toContain("NEEDLE");
    expect(quote.length).toBeLessThanOrEqual(122);
    expect(quote.startsWith("…")).toBe(true);
  });

  it("scores distinct token overlap", () => {
    expect(lexicalChunkScore("redis cache redis", ["redis", "cache", "redis"])).toBe(2);
  });
});