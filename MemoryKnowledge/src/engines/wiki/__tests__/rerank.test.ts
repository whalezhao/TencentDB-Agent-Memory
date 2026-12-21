import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../config.js";
import { buildRerankDocument, parseListwiseOrder, rerankFromLlmConfig, rerankHits } from "../rerank.js";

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
      rerankFromLlmConfig({
        ...baseLlm,
        rerankEnabled: true,
        rerankMode: "endpoint",
        rerankModel: "m",
      }),
    ).toBeNull();
    const cfg = rerankFromLlmConfig({
      ...baseLlm,
      rerankEnabled: true,
      rerankMode: "endpoint",
      rerankBaseUrl: "https://r.example/v1/",
      rerankApiKey: "rk",
      rerankModel: "bge-reranker-v2-m3",
      rerankTopN: 20,
    });
    expect(cfg).toMatchObject({ baseUrl: "https://r.example/v1/", apiKey: "rk", model: "bge-reranker-v2-m3" });
  });

  it("builds listwise mode by default from the existing chat LLM config with a 30s default timeout", () => {
    expect(
      rerankFromLlmConfig({ ...baseLlm, rerankEnabled: true, rerankMode: "listwise" }),
    ).toMatchObject({
      mode: "listwise",
      baseUrl: "https://chat.example/v1",
      apiKey: "k",
      model: "chat",
      timeoutMs: 30000,
    });
    expect(rerankFromLlmConfig({ ...baseLlm, rerankEnabled: true })).toMatchObject({
      mode: "listwise",
      fusionMode: "full",
    });
    expect(
      rerankFromLlmConfig({ ...baseLlm, baseUrl: "", rerankEnabled: true, rerankMode: "listwise" }),
    ).toBeNull();
    const endpoint = rerankFromLlmConfig({
      ...baseLlm,
      rerankEnabled: true,
      rerankMode: "endpoint",
      rerankBaseUrl: "https://r.example/v1",
      rerankModel: "m",
    });
    expect(endpoint).toMatchObject({ timeoutMs: 1800 });
    expect(endpoint?.mode).toBeUndefined();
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

  it("listwise mode orders rich documents via chat LLM, preserves scores, caches and falls back", async () => {
    const hits = [
      { id: "a", score: 10 },
      { id: "b", score: 8 },
      { id: "c", score: 6 },
      { id: "d", score: 4 },
    ];
    const chat = vi.fn(async () => "```json\n[2, 0, 1]\n```");
    const cfg = {
      mode: "listwise" as const,
      baseUrl: "https://chat.example/v1",
      model: "listwise-model",
      apiKey: "k",
      topN: 3,
      client: { chat },
    };
    const docs = (h: { id: string }) => `title-${h.id}\nsnippet-${h.id}`;
    const out = await rerankHits(cfg, "listwise query", hits, docs);
    expect(out.reranked).toBe(true);
    // Default listwise fusion is RRF 1:1 with k=60: ranks a(1,2)>c(3,1)>b(2,3)>d(4,4).
    expect(out.hits.map((h) => h.id)).toEqual(["a", "c", "b", "d"]);
    expect(out.hits.map((h) => h.score)).toEqual([10, 8, 6, 4]);
    expect(chat).toHaveBeenCalledTimes(1);
    const params = chat.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(String(params.prompt)).toContain("title-a\nsnippet-a");
    expect(String(params.prompt)).toContain("[2] title-c\nsnippet-c");
    expect(String(params.system)).toContain("JSON array only");
    expect(String(params.system)).toContain("no code fences");
    expect(params.maxOutputTokens).toBe(4096);
    expect(params.temperature).toBe(0);
    expect(params.abortSignal).toBeInstanceOf(AbortSignal);

    const cached = await rerankHits(cfg, "listwise query", hits, docs);
    expect(cached.hits.map((h) => h.id)).toEqual(["a", "c", "b", "d"]);
    expect(chat).toHaveBeenCalledTimes(1);

    const failing = await rerankHits(
      { ...cfg, client: { chat: vi.fn(async () => { throw new Error("timeout"); }) } },
      "unique-listwise-fail",
      hits,
      docs,
    );
    expect(failing.reranked).toBe(false);
    expect(failing.hits).toEqual(hits);

    const malformed = await rerankHits(
      { ...cfg, client: { chat: vi.fn(async () => "no indices here") } },
      "unique-listwise-malformed",
      hits,
      docs,
    );
    expect(malformed.reranked).toBe(false);
    expect(malformed.hits).toEqual(hits);
  });

  it("allows overriding listwise max output tokens via config/env", async () => {
    const prev = process.env.LLM_RERANK_MAX_OUTPUT_TOKENS;
    try {
      delete process.env.LLM_RERANK_MAX_OUTPUT_TOKENS;
      expect(loadConfig().llm.rerankMaxOutputTokens).toBeUndefined();
      process.env.LLM_RERANK_MAX_OUTPUT_TOKENS = "8192";
      expect(loadConfig().llm.rerankMaxOutputTokens).toBe(8192);
      expect(
        rerankFromLlmConfig({
          ...baseLlm,
          rerankEnabled: true,
          rerankMode: "listwise",
          rerankMaxOutputTokens: 8192,
        }),
      ).toMatchObject({ mode: "listwise", maxOutputTokens: 8192 });
    } finally {
      if (prev === undefined) delete process.env.LLM_RERANK_MAX_OUTPUT_TOKENS;
      else process.env.LLM_RERANK_MAX_OUTPUT_TOKENS = prev;
    }

    const hits = [
      { id: "a", score: 2 },
      { id: "b", score: 1 },
    ];
    const chat = vi.fn(async () => "[1, 0]");
    const out = await rerankHits(
      {
        mode: "listwise",
        baseUrl: "https://chat.example/v1",
        model: "listwise-override-model",
        maxOutputTokens: 8192,
        fusionMode: "full",
        client: { chat },
      },
      "listwise override query",
      hits,
      (h) => h.id,
    );
    expect(out.reranked).toBe(true);
    expect(out.hits.map((h) => h.id)).toEqual(["b", "a"]);
    expect((chat.mock.calls[0]?.[0] as Record<string, unknown>).maxOutputTokens).toBe(8192);
  });

  it("fuses full top-N listwise order with original order using RRF 1:1 (k=60)", async () => {
    const hits = [
      { id: "a", score: 9 },
      { id: "b", score: 7 },
      { id: "c", score: 5 },
      { id: "d", score: 4 },
      { id: "e", score: 2 },
    ];
    const chat = vi.fn(async () => "[4, 0, 3, 1, 2]");
    const out = await rerankHits(
      {
        mode: "listwise",
        baseUrl: "https://chat.example/v1",
        model: "rrf-default-model",
        topN: 5,
        client: { chat },
      },
      "rrf default query",
      hits,
      (h) => h.id,
    );
    expect(out.reranked).toBe(true);
    expect(out.hits.map((h) => h.id)).toEqual(["a", "e", "b", "d", "c"]);
    expect(out.hits.map((h) => h.score)).toEqual([9, 7, 5, 4, 2]);
    expect(chat).toHaveBeenCalledTimes(1);
    const prompt = String((chat.mock.calls[0]?.[0] as Record<string, unknown>).prompt);
    expect((prompt.match(/^\[\d+\]/gm) ?? []).length).toBe(5);
  });

  it("changes the fused order when base/LLM RRF weights change", async () => {
    const hits = [
      { id: "a", score: 10 },
      { id: "b", score: 8 },
      { id: "c", score: 6 },
      { id: "d", score: 4 },
    ];
    const chat = vi.fn(async () => "[3, 2, 1, 0]");
    const baseHeavy = await rerankHits(
      {
        mode: "listwise",
        baseUrl: "https://chat.example/v1",
        model: "rrf-weights-base-model",
        topN: 4,
        baseWeight: 100,
        llmWeight: 1,
        client: { chat },
      },
      "rrf weights base query",
      hits,
      (h) => h.id,
    );
    expect(baseHeavy.hits.map((h) => h.id)).toEqual(["a", "b", "c", "d"]);

    const llmHeavy = await rerankHits(
      {
        mode: "listwise",
        baseUrl: "https://chat.example/v1",
        model: "rrf-weights-llm-model",
        topN: 4,
        baseWeight: 1,
        llmWeight: 100,
        client: { chat },
      },
      "rrf weights llm query",
      hits,
      (h) => h.id,
    );
    expect(llmHeavy.hits.map((h) => h.id)).toEqual(["d", "c", "b", "a"]);
  });

  it("keeps legacy listwise full-ordering behavior when fusion mode is full", async () => {
    const hits = [
      { id: "a", score: 10 },
      { id: "b", score: 8 },
      { id: "c", score: 6 },
      { id: "d", score: 4 },
    ];
    const chat = vi.fn(async () => "[2, 0, 1]");
    const out = await rerankHits(
      {
        mode: "listwise",
        baseUrl: "https://chat.example/v1",
        model: "full-mode-model",
        topN: 3,
        fusionMode: "full",
        client: { chat },
      },
      "full mode query",
      hits,
      (h) => h.id,
    );
    expect(out.reranked).toBe(true);
    expect(out.hits.map((h) => h.id)).toEqual(["c", "a", "b", "d"]);
    expect(out.hits.map((h) => h.score)).toEqual([10, 8, 6, 4]);
  });

  it("maps fusion and rerank env vars and defaults into listwise rerank config", () => {
    const keys = [
      "LLM_RERANK_ENABLED",
      "LLM_RERANK_MODE",
      "LLM_RERANK_FUSION",
      "LLM_RERANK_BASE_WEIGHT",
      "LLM_RERANK_LLM_WEIGHT",
    ] as const;
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) delete process.env[k];
      const defaults = loadConfig().llm;
      expect(defaults.rerankEnabled).toBe(true);
      expect(defaults.rerankMode).toBe("listwise");
      expect(defaults.rerankFusion).toBe("full");
      expect(defaults.rerankBaseWeight).toBe(1);
      expect(defaults.rerankLlmWeight).toBe(1);
      expect(
        rerankFromLlmConfig({
          ...baseLlm,
          rerankEnabled: true,
          rerankMode: "listwise",
        }),
      ).toMatchObject({
        mode: "listwise",
        fusionMode: "full",
        baseWeight: 1,
        llmWeight: 1,
        rrfK: 60,
      });

      process.env.LLM_RERANK_ENABLED = "false";
      process.env.LLM_RERANK_MODE = "endpoint";
      process.env.LLM_RERANK_FUSION = "rrf";
      process.env.LLM_RERANK_BASE_WEIGHT = "2";
      process.env.LLM_RERANK_LLM_WEIGHT = "0.5";
      const env = loadConfig().llm;
      expect(env.rerankEnabled).toBe(false);
      expect(env.rerankMode).toBe("endpoint");
      expect(env.rerankFusion).toBe("rrf");
      expect(env.rerankBaseWeight).toBe(2);
      expect(env.rerankLlmWeight).toBe(0.5);
      expect(
        rerankFromLlmConfig({
          ...baseLlm,
          rerankEnabled: true,
          rerankMode: "listwise",
          rerankFusion: env.rerankFusion,
          rerankBaseWeight: env.rerankBaseWeight,
          rerankLlmWeight: env.rerankLlmWeight,
        }),
      ).toMatchObject({
        mode: "listwise",
        fusionMode: "rrf",
        baseWeight: 2,
        llmWeight: 0.5,
      });
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k]!;
      }
    }
  });

  it("maps hybrid-safe and entity-ppr env vars with back-compat defaults", () => {
    const keys = [
      "LLM_RERANK_HYBRID_SAFE",
      "LLM_RERANK_HYBRID_GATE_SCORE",
      "LLM_ENTITY_PPR_SEED_WEIGHT",
      "LLM_ENTITY_PPR_VECTOR_SEED_WEIGHT",
      "LLM_ENTITY_PPR_SEED_DECAY",
      "LLM_ENTITY_PPR_SEED_FLOOR",
      "LLM_ENTITY_PPR_PAGE_SCALE",
      "LLM_ENTITY_PPR_ENTITY_SCALE",
      "LLM_HYBRID_KEYWORDS_FUSION",
      "LLM_HYBRID_KEYWORDS_WEIGHT",
      "LLM_HYBRID_KEYWORDS_CANDIDATES",
      "LLM_ENTITY_PPR_RERANK",
      "LLM_ENTITY_PPR_RERANK_CANDIDATES",
      "LLM_ENTITY_PPR_SEED_TOP_K",
      "LLM_ENTITY_PPR_PAGE_SEED_WEIGHT",
      "LLM_ENTITY_PPR_STRUCTURAL_FILTER",
      "LLM_ENTITY_PPR_DEPTH1_BOOST",
      "LLM_ENTITY_PPR_BM25_SEEDS",
      "LLM_REWRITE_KEYWORD_TAIL",
    ] as const;
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) delete process.env[k];
      const defaults = loadConfig().llm;
      expect(defaults.rerankHybridSafe).toBe(true);
      expect(defaults.rerankHybridGateScore).toBe(12);
      expect(defaults.entityPprSeedWeight).toBe(0.8);
      expect(defaults.entityPprVectorSeedWeight).toBe(0);
      expect(defaults.entityPprSeedDecay).toBe(0.12);
      expect(defaults.entityPprSeedFloor).toBe(0);
      expect(defaults.entityPprPageScale).toBe(1);
      expect(defaults.entityPprEntityScale).toBe(1);
      expect(defaults.hybridKeywordsFusion).toBe(true);
      expect(defaults.hybridKeywordsWeight).toBe(0.5);
      expect(defaults.hybridKeywordsCandidates).toBe(false);
      expect(defaults.entityPprRerank).toBe(false);
      expect(defaults.entityPprRerankCandidates).toBe(20);
      expect(defaults.entityPprSeedTopK).toBe(8);
      expect(defaults.entityPprPageSeedWeight).toBe(1);
      expect(defaults.entityPprStructuralFilter).toBe(false);
      expect(defaults.entityPprDepth1Boost).toBe(false);
      expect(defaults.entityPprBm25Seeds).toBe(true);
      expect(defaults.rewriteKeywordTailReplace).toBe(false);
      expect(
        rerankFromLlmConfig({
          ...baseLlm,
          rerankEnabled: true,
          rerankMode: "endpoint",
          rerankBaseUrl: "https://r.example/v1",
          rerankModel: "m",
        }),
      ).toMatchObject({ hybridSafe: true, hybridGateScore: 12 });

      process.env.LLM_RERANK_HYBRID_SAFE = "false";
      process.env.LLM_RERANK_HYBRID_GATE_SCORE = "3";
      process.env.LLM_ENTITY_PPR_SEED_WEIGHT = "0.3";
      process.env.LLM_ENTITY_PPR_VECTOR_SEED_WEIGHT = "0.5";
      process.env.LLM_ENTITY_PPR_SEED_DECAY = "0.25";
      process.env.LLM_ENTITY_PPR_SEED_FLOOR = "0.4";
      process.env.LLM_ENTITY_PPR_PAGE_SCALE = "2";
      process.env.LLM_ENTITY_PPR_ENTITY_SCALE = "3";
      process.env.LLM_HYBRID_KEYWORDS_FUSION = "false";
      process.env.LLM_HYBRID_KEYWORDS_WEIGHT = "0.25";
      process.env.LLM_HYBRID_KEYWORDS_CANDIDATES = "true";
      process.env.LLM_ENTITY_PPR_RERANK = "true";
      process.env.LLM_ENTITY_PPR_RERANK_CANDIDATES = "7";
      process.env.LLM_ENTITY_PPR_SEED_TOP_K = "4";
      process.env.LLM_ENTITY_PPR_PAGE_SEED_WEIGHT = "0.5";
      process.env.LLM_ENTITY_PPR_STRUCTURAL_FILTER = "true";
      process.env.LLM_ENTITY_PPR_DEPTH1_BOOST = "true";
      process.env.LLM_ENTITY_PPR_BM25_SEEDS = "false";
      process.env.LLM_REWRITE_KEYWORD_TAIL = "true";
      const env = loadConfig().llm;
      expect(env.rerankHybridSafe).toBe(false);
      expect(env.rerankHybridGateScore).toBe(3);
      expect(env.entityPprSeedWeight).toBe(0.3);
      expect(env.entityPprVectorSeedWeight).toBe(0.5);
      expect(env.entityPprSeedDecay).toBe(0.25);
      expect(env.entityPprSeedFloor).toBe(0.4);
      expect(env.entityPprPageScale).toBe(2);
      expect(env.entityPprEntityScale).toBe(3);
      expect(env.hybridKeywordsFusion).toBe(false);
      expect(env.hybridKeywordsWeight).toBe(0.25);
      expect(env.hybridKeywordsCandidates).toBe(true);
      expect(env.entityPprRerank).toBe(true);
      expect(env.entityPprRerankCandidates).toBe(7);
      expect(env.entityPprSeedTopK).toBe(4);
      expect(env.entityPprPageSeedWeight).toBe(0.5);
      expect(env.entityPprStructuralFilter).toBe(true);
      expect(env.entityPprDepth1Boost).toBe(true);
      expect(env.entityPprBm25Seeds).toBe(false);
      expect(env.rewriteKeywordTailReplace).toBe(true);
      expect(
        rerankFromLlmConfig({
          ...baseLlm,
          rerankEnabled: true,
          rerankMode: "endpoint",
          rerankBaseUrl: "https://r.example/v1",
          rerankModel: "m",
          rerankHybridSafe: env.rerankHybridSafe,
          rerankHybridGateScore: env.rerankHybridGateScore,
        }),
      ).toMatchObject({ hybridSafe: false, hybridGateScore: 3 });
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k]!;
      }
    }
  });

  it("defaults rewrite, answer and hybrid keyword knobs on with env overrides", () => {
    const keys = [
      "LLM_REWRITE_ENABLED",
      "LLM_REWRITE_MODE",
      "LLM_REWRITE_KEYWORDS_SOURCE",
      "LLM_REWRITE_KEYWORD_FUSION",
      "LLM_REWRITE_KEYWORD_GATE_SCORE",
      "LLM_REWRITE_BASE_WEIGHT",
      "LLM_REWRITE_KEYWORD_WEIGHT",
      "LLM_REWRITE_PROTECT_TOP1",
      "LLM_ANSWER_ENABLED",
      "LLM_HYBRID_KEYWORDS_FUSION",
      "LLM_HYBRID_KEYWORDS_WEIGHT",
    ] as const;
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) delete process.env[k];
      const defaults = loadConfig().llm;
      expect(defaults.rerankEnabled).toBe(true);
      expect(defaults.rerankMode).toBe("listwise");
      expect(defaults.rerankFusion).toBe("full");
      expect(defaults.rewriteEnabled).toBe(true);
      expect(defaults.rewriteMode).toBe("keywords");
      expect(defaults.rewriteKeywordsSource).toBe("deterministic");
      expect(defaults.rewriteWeightedFusion).toBe(false);
      expect(defaults.rewriteKeywordTailReplace).toBe(false);
      expect(defaults.rewriteKeywordFusion).toBe(true);
      expect(defaults.rewriteKeywordGateScore).toBe(11);
      expect(defaults.rewriteBaseWeight).toBe(2);
      expect(defaults.rewriteKeywordWeight).toBe(1);
      expect(defaults.rewriteProtectTop1).toBe(true);
      expect(defaults.hybridKeywordsFusion).toBe(true);
      expect(defaults.hybridKeywordsWeight).toBe(0.5);
      expect(defaults.answerEnabled).toBe(true);

      process.env.LLM_REWRITE_ENABLED = "false";
      process.env.LLM_REWRITE_MODE = "hyde";
      process.env.LLM_REWRITE_KEYWORDS_SOURCE = "llm";
      process.env.LLM_REWRITE_KEYWORD_FUSION = "false";
      process.env.LLM_REWRITE_KEYWORD_GATE_SCORE = "7";
      process.env.LLM_REWRITE_BASE_WEIGHT = "1.5";
      process.env.LLM_REWRITE_KEYWORD_WEIGHT = "2";
      process.env.LLM_REWRITE_PROTECT_TOP1 = "false";
      process.env.LLM_ANSWER_ENABLED = "false";
      process.env.LLM_HYBRID_KEYWORDS_FUSION = "false";
      process.env.LLM_HYBRID_KEYWORDS_WEIGHT = "0.2";
      const env = loadConfig().llm;
      expect(env.rewriteEnabled).toBe(false);
      expect(env.rewriteMode).toBe("hyde");
      expect(env.rewriteKeywordsSource).toBe("llm");
      expect(env.rewriteKeywordFusion).toBe(false);
      expect(env.rewriteKeywordGateScore).toBe(7);
      expect(env.rewriteBaseWeight).toBe(1.5);
      expect(env.rewriteKeywordWeight).toBe(2);
      expect(env.rewriteProtectTop1).toBe(false);
      expect(env.answerEnabled).toBe(false);
      expect(env.hybridKeywordsFusion).toBe(false);
      expect(env.hybridKeywordsWeight).toBe(0.2);
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k]!;
      }
    }
  });

  it("supports a pluggable listwise fusion hook and repairs its index order", async () => {
    const hits = [
      { id: "a", score: 9 },
      { id: "b", score: 7 },
      { id: "c", score: 5 },
    ];
    const chat = vi.fn(async () => "[2, 0, 1]");
    const seen: unknown[] = [];
    const out = await rerankHits(
      {
        mode: "listwise",
        baseUrl: "https://chat.example/v1",
        model: "fusion-model",
        topN: 3,
        client: { chat },
        fusion: (input) => {
          seen.push(input);
          // Promote only listwise's top item, keep the rest original.
          return [input.listwiseOrder[0]!, 0, 1, 2, 9];
        },
      },
      "fusion query",
      hits,
      (h) => h.id,
    );
    expect(seen[0]).toMatchObject({ listwiseOrder: [2, 0, 1], originalOrder: [0, 1, 2], originalScores: [9, 7, 5], topN: 3 });
    expect(out.hits.map((h) => h.id)).toEqual(["c", "a", "b"]);
    expect(out.hits.map((h) => h.score)).toEqual([9, 7, 5]);

    const throwing = await rerankHits(
      {
        mode: "listwise",
        baseUrl: "https://chat.example/v1",
        model: "fusion-throw-model",
        topN: 3,
        client: { chat },
        fusion: () => {
          throw new Error("bad fusion");
        },
      },
      "fusion-throw query",
      hits,
      (h) => h.id,
    );
    expect(throwing.reranked).toBe(false);
    expect(throwing.hits).toEqual(hits);
  });

  it("parses robust listwise index arrays", () => {
    expect(parseListwiseOrder('```json\n[2, 0, 1]\n```', 3)).toEqual([2, 0, 1]);
    expect(parseListwiseOrder('{"order":[1,0]}', 2)).toEqual([1, 0]);
    expect(parseListwiseOrder("[2, 0", 3)).toEqual([2, 0, 1]);
    expect(parseListwiseOrder("[2, 2, 9, -1, 0]", 3)).toEqual([2, 0, 1]);
    expect(parseListwiseOrder("no indices", 3)).toBeNull();
    // Missing one index: accept the partial order, append missing baseline indices in order.
    expect(parseListwiseOrder("[2,0,3,4,1,5,6,7,8,9]", 11)).toEqual([
      2, 0, 3, 4, 1, 5, 6, 7, 8, 9, 10,
    ]);
    // Duplicate indices are deduplicated; missing tail is appended baseline-first.
    expect(parseListwiseOrder("[1,1,0,1]", 4)).toEqual([1, 0, 2, 3]);
    // Out-of-range and negative indices are ignored; valid partial order survives.
    expect(parseListwiseOrder("[99,-1,2,0]", 3)).toEqual([2, 0, 1]);
    // Empty array / zero valid indices fall back to baseline (null).
    expect(parseListwiseOrder("[]", 3)).toBeNull();
    expect(parseListwiseOrder("[7,8,9]", 3)).toBeNull();
  });

  it("builds rerank documents from the 1-2 most query-relevant evidence chunks and truncates", () => {
    const chunks = [
      { text: "Unrelated deployment notes about backups.", source_file: "a.md", start_line: 1, end_line: 2 },
      { text: "LRU cache eviction removes the least recently used cache entry.", source_file: "b.md", start_line: 5, end_line: 8 },
      { text: "Cache LRU eviction is configured via maxEntries and ttl.", source_file: "c.md", start_line: 9, end_line: 12 },
      { text: "Another cache mismatch note with eviction hints.", source_file: "d.md", start_line: 13, end_line: 14 },
    ];
    const doc = buildRerankDocument(
      { title: "Cache", snippet: "static snippet" },
      chunks,
      ["LRU", "cache", "eviction"],
    );
    expect(doc.startsWith("Cache\n")).toBe(true);
    expect(doc).toContain("static snippet");
    expect(doc).toContain("LRU cache eviction removes");
    expect(doc).toContain("Cache LRU eviction is configured");
    expect(doc).not.toContain("Unrelated deployment");

    const truncated = buildRerankDocument({ title: "T" }, chunks, ["LRU"], { maxChars: 50 });
    expect(truncated.length).toBeLessThanOrEqual(50);

    const fallback = buildRerankDocument(
      { title: "OnlyTitle", snippet: "snippet body" },
      [],
      ["nothing"],
      { maxChars: 60 },
    );
    expect(fallback).toBe("OnlyTitle\nsnippet body");
    expect(buildRerankDocument({ title: "" }, [], [])).toBe("");
  });

  it("uses fallback page body when no chunks are linked and text matches query tokens", () => {
    const doc = buildRerankDocument(
      { title: "Body" },
      [],
      ["widget"],
      { fallbackBody: "---\ntitle: Body\n---\nWidget configuration lives here." },
    );
    expect(doc).toBe("Body\nWidget configuration lives here.");
  });
});
