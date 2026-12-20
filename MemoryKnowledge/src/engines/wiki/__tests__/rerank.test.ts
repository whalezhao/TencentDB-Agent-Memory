import { describe, expect, it, vi } from "vitest";
import { rerankFromLlmConfig, rerankHits } from "../rerank.js";

const baseLlm = {
  mode: "custom" as const,
  protocol: "openai" as const,
  provider: "custom",
  apiKey: "k",
  model: "chat",
  baseUrl: "https://chat.example/v1",
  maxTokens: 100,
  timeoutMs: 1000,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("rerank", () => {
  it("is disabled unless explicitly enabled with a base URL and model", () => {
    expect(rerankFromLlmConfig(null)).toBeNull();
    expect(
      rerankFromLlmConfig({ ...baseLlm, rerankBaseUrl: "https://r.example/v1", rerankModel: "m" }),
    ).toBeNull();
    expect(
      rerankFromLlmConfig({ ...baseLlm, rerankEnabled: true, rerankModel: "m" }),
    ).toBeNull();
    const cfg = rerankFromLlmConfig({
      ...baseLlm,
      rerankEnabled: true,
      rerankBaseUrl: "https://r.example/v1/",
      rerankApiKey: "rk",
      rerankModel: "bge-reranker-v2-m3",
      rerankTopN: 20,
    });
    expect(cfg).toMatchObject({ baseUrl: "https://r.example/v1/", apiKey: "rk", model: "bge-reranker-v2-m3" });
  });

  it("reorders top-N hits by reranker score while preserving the score multiset", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ results: [{ index: 2, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 }, { index: 1, relevance_score: 0.5 }] }),
    );
    const hits = [
      { id: "a", score: 10 },
      { id: "b", score: 8 },
      { id: "c", score: 6 },
      { id: "d", score: 4 },
    ];
    const out = await rerankHits(
      { baseUrl: "https://r.example/v1", model: "m", apiKey: "k1", topN: 3, fetchImpl: fetchImpl as never },
      "query",
      hits,
      (h) => `doc-${h.id}`,
    );
    expect(out.reranked).toBe(true);
    expect(out.hits.map((h) => h.id)).toEqual(["c", "b", "a", "d"]);
    expect(out.hits.map((h) => h.score)).toEqual([10, 8, 6, 4]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://r.example/v1/rerank");
    expect(JSON.parse(String(init.body))).toMatchObject({ model: "m", query: "query", top_n: 3 });
  });

  it("falls back to the original ordering on HTTP error, malformed body and timeout", async () => {
    const hits = [
      { id: "a", score: 10 },
      { id: "b", score: 8 },
    ];
    const doc = (h: { id: string }) => h.id;
    for (const fetchImpl of [
      vi.fn(async () => jsonResponse({ error: "boom" }, 500)),
      vi.fn(async () => jsonResponse({ nonsense: true })),
      vi.fn(async () => {
        throw new Error("TimeoutError");
      }),
    ]) {
      const out = await rerankHits(
        { baseUrl: "https://r.example/v1", model: "m", fetchImpl: fetchImpl as never },
        "unique-fallback-query",
        hits,
        doc,
      );
      expect(out.reranked).toBe(false);
      expect(out.hits).toEqual(hits);
    }
  });

  it("caches repeated identical requests", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ results: [{ index: 1, score: 1 }, { index: 0, score: 0 }] }));
    const cfg = { baseUrl: "https://r.example/v1", model: "cache-model", apiKey: "cache-key", fetchImpl: fetchImpl as never };
    const hits = [
      { id: "x", score: 2 },
      { id: "y", score: 1 },
    ];
    const first = await rerankHits(cfg, "cache-query", hits, (h) => h.id);
    const second = await rerankHits(cfg, "cache-query", hits, (h) => h.id);
    expect(first.hits.map((h) => h.id)).toEqual(["y", "x"]);
    expect(second.hits.map((h) => h.id)).toEqual(["y", "x"]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
