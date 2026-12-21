import { describe, expect, it, vi } from "vitest";
import { deterministicKeywords, expandQuery, rewriteFromLlmConfig, rewriteQuery } from "../query-rewrite.js";
import type { ChatParams } from "../ingest-v2/llm.js";

const llm = {
  mode: "custom" as const,
  protocol: "openai" as const,
  provider: "custom",
  apiKey: "k",
  model: "chat",
  baseUrl: "https://chat.example/v1",
  maxTokens: 100,
  timeoutMs: 1000,
  rewriteEnabled: true,
};

describe("query rewrite", () => {
  it("is disabled unless enabled and configured", () => {
    expect(rewriteFromLlmConfig({ ...llm, rewriteEnabled: false })).toBeNull();
    expect(rewriteFromLlmConfig({ ...llm, apiKey: "" })).toBeNull();
    expect(rewriteFromLlmConfig(llm)).not.toBeNull();
  });

  it("maps keyword fusion gate defaults and overrides from LlmConfig", () => {
    const defaults = rewriteFromLlmConfig(llm);
    expect(defaults?.keywordFusion).toBe(true);
    expect(defaults?.keywordGateScore).toBe(11);
    expect(defaults?.baseWeight).toBe(2);
    expect(defaults?.keywordWeight).toBe(1);
    expect(defaults?.protectTop1).toBe(true);
    const custom = rewriteFromLlmConfig({
      ...llm,
      rewriteKeywordFusion: false,
      rewriteKeywordGateScore: 5,
      rewriteBaseWeight: 0.5,
      rewriteKeywordWeight: 3,
      rewriteProtectTop1: false,
    });
    expect(custom?.keywordFusion).toBe(false);
    expect(custom?.keywordGateScore).toBe(5);
    expect(custom?.baseWeight).toBe(0.5);
    expect(custom?.keywordWeight).toBe(3);
    expect(custom?.protectTop1).toBe(false);
  });

  it("parses JSON array keywords and removes the original query", async () => {
    const client = {
      chat: async () =>
        '```json\n["LRU 缓存 淘汰", "LRU eviction", "缓存淘汰", "LRU 缓存 淘汰"]\n```',
    };
    const out = await rewriteQuery("那个缓存满了咋整", { client, maxKeywords: 5 });
    expect(out).toEqual(["LRU 缓存 淘汰", "LRU eviction", "缓存淘汰"]);
  });

  it("falls back to line-separated output for models ignoring JSON", async () => {
    const client = { chat: async () => "- 限流\n- rate limiting\n" };
    const out = await rewriteQuery("怎么防止请求太多", { client });
    expect(out).toEqual(["限流", "rate limiting"]);
  });

  it("returns [] on failure/timeout/empty without throwing", async () => {
    expect(await rewriteQuery("q", { client: { chat: async () => { throw new Error("abort"); } } })).toEqual([]);
    expect(await rewriteQuery("q", { client: { chat: async () => "   " } })).toEqual([]);
    expect(await rewriteQuery("q", null)).toEqual([]);
    expect(await rewriteQuery("   ", { client: { chat: async () => '["x"]' } })).toEqual([]);
  });

  it("reserves reasoning output budget and recovers keywords from truncated JSON", async () => {
    let seen: { maxOutputTokens?: number } = {};
    const client = {
      chat: async (params: { maxOutputTokens?: number }) => {
        seen = params;
        return '```json\n["LRU 缓存", "rate limiting';
      },
    };
    const out = await rewriteQuery("reasoning-truncated-query", { client });
    expect(seen.maxOutputTokens).toBeGreaterThanOrEqual(512);
    expect(out).toEqual(["LRU 缓存"]);

    const two = await rewriteQuery("reasoning-truncated-query-2", {
      client: { chat: async () => '["LRU 缓存", "缓存淘汰", "rate limiting' },
    });
    expect(two).toEqual(["LRU 缓存", "缓存淘汰"]);

    // No complete JSON string: line fallback must not leak bracket/quote debris.
    const partial = await rewriteQuery("reasoning-truncated-query-3", {
      client: { chat: async () => '["LRU 缓存' },
    });
    expect(partial).toEqual(["LRU 缓存"]);
  });

  it("hyde mode returns a hypothetical passage, caches it and degrades on failure", async () => {
    const chat = vi.fn(async (_params: ChatParams) => "LRU 缓存通过淘汰最久未使用的条目来控制容量，常用于服务端缓存。");
    const cfg = { client: { chat }, mode: "hyde" as const };
    const first = await expandQuery("hyde-cache-query", cfg);
    expect(first).toEqual({
      mode: "hyde",
      hyde: "LRU 缓存通过淘汰最久未使用的条目来控制容量，常用于服务端缓存。",
      variants: [],
    });
    const second = await expandQuery("hyde-cache-query", cfg);
    expect(second).toEqual(first);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(chat.mock.calls[0]?.[0]).toMatchObject({ label: "wiki-rewrite-hyde", temperature: 0 });

    const failed = await expandQuery("hyde-fail-query", {
      mode: "hyde",
      client: { chat: async () => { throw new Error("timeout"); } },
    });
    expect(failed).toEqual({ mode: "hyde", variants: [] });
    const empty = await expandQuery("hyde-empty-query", { mode: "hyde", client: { chat: async () => "   " } });
    expect(empty).toEqual({ mode: "hyde", variants: [] });
  });

  it("multiquery mode returns 2-3 rewritten queries excluding the original and caches them", async () => {
    const chat = vi.fn(async (_params: ChatParams) => '["LRU cache eviction", "缓存淘汰策略", "LRU 缓存 淘汰", "LRU cache eviction"]');
    const cfg = { client: { chat }, mode: "multiquery" as const, maxKeywords: 3 };
    const out = await expandQuery("multiquery-query", cfg);
    expect(out.mode).toBe("multiquery");
    expect(out.variants).toEqual(["LRU cache eviction", "缓存淘汰策略", "LRU 缓存 淘汰"]);
    expect(chat.mock.calls[0]?.[0]).toMatchObject({ label: "wiki-rewrite-multiquery" });
    const again = await expandQuery("multiquery-query", cfg);
    expect(again).toEqual(out);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it("uses 4096 output budget for hyde/multiquery, keeps keywords short and honors overrides", async () => {
    const seen: number[] = [];
    const mkClient = (response: string) => ({
      chat: async (params: ChatParams) => {
        seen.push(params.maxOutputTokens ?? 0);
        return response;
      },
    });
    await expandQuery("budget-hyde-default", {
      mode: "hyde",
      client: mkClient("hypothetical answer passage"),
    });
    await expandQuery("budget-hyde-override", {
      mode: "hyde",
      maxOutputTokens: 8192,
      client: mkClient("hypothetical answer passage"),
    });
    await expandQuery("budget-multiquery-default", {
      mode: "multiquery",
      client: mkClient('["query one", "query two"]'),
    });
    await expandQuery("budget-multiquery-override", {
      mode: "multiquery",
      maxOutputTokens: 6000,
      client: mkClient('["query three", "query four"]'),
    });
    await rewriteQuery("budget-keywords-short", {
      client: mkClient('["keyword one"]'),
      maxOutputTokens: 8192,
    });
    expect(seen).toEqual([4096, 8192, 4096, 6000, 1024]);
  });

  it("keyword prompt uses maxKeywords range and entity/slug/synonym guidance", async () => {
    const prompts: string[] = [];
    const client = {
      chat: async (params: ChatParams) => {
        prompts.push(params.system);
        return JSON.stringify(["design-to-code", "design to code", "设计转代码", "Figma 转前端", "设计稿生成代码"]);
      },
    };
    await rewriteQuery("how to turn design into code", { client, maxKeywords: 8 });
    expect(prompts[0]).toContain("2-8 条");
    expect(prompts[0]).toContain("中英文写法");
    expect(prompts[0]).toContain("页面标题或 slug");
    expect(prompts[0]).toContain("design-to-code");
    expect(prompts[0]).toContain("口语同义改写");
    expect(prompts[0]).toContain("JSON 字符串数组");

    const defaultPrompt: string[] = [];
    await rewriteQuery("default limit", {
      client: { chat: async (params: ChatParams) => (defaultPrompt.push(params.system), '["default keyword"]') },
    });
    expect(defaultPrompt[0]).toContain("2-5 条");
  });

  it("caps keyword output at maxKeywords when the model returns more", async () => {
    const eight = JSON.stringify(["k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8"]);
    const limited5 = await rewriteQuery("truncate-to-5", {
      client: { chat: async () => eight },
      maxKeywords: 5,
    });
    expect(limited5).toEqual(["k1", "k2", "k3", "k4", "k5"]);
    const eightOut = await rewriteQuery("allow-8", {
      client: { chat: async () => eight },
      maxKeywords: 8,
    });
    expect(eightOut).toEqual(["k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8"]);
  });

  it("retries once when keyword rewrite returns empty output", async () => {
    const chat = vi.fn(async () => (chat.mock.calls.length === 1 ? "[]" : '["retry keyword"]'));
    const out = await rewriteQuery("retry-empty-query", { client: { chat } });
    expect(out).toEqual(["retry keyword"]);
    expect(chat).toHaveBeenCalledTimes(2);
    expect(chat.mock.calls[0]?.[0]).toMatchObject({ label: "wiki-rewrite", maxOutputTokens: 1024 });
    expect(chat.mock.calls[1]?.[0]).toMatchObject({ label: "wiki-rewrite", maxOutputTokens: 1024 });
    expect(chat.mock.calls[1]?.[0].abortSignal).toBeDefined();

    const stillEmpty = vi.fn(async () => "   ");
    expect(await rewriteQuery("retry-still-empty", { client: { chat: stillEmpty } })).toEqual([]);
    expect(stillEmpty).toHaveBeenCalledTimes(2);
  });

  it("retries once when HyDE returns empty output", async () => {
    const chat = vi.fn(async () => (chat.mock.calls.length === 1 ? "   " : "A hypothetical passage about caches."));
    const out = await expandQuery("retry-hyde-empty", { mode: "hyde", client: { chat } });
    expect(out).toEqual({ mode: "hyde", hyde: "A hypothetical passage about caches.", variants: [] });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(chat.mock.calls[0]?.[0]).toMatchObject({ label: "wiki-rewrite-hyde" });
    expect(chat.mock.calls[1]?.[0]).toMatchObject({ label: "wiki-rewrite-hyde" });
  });

  it("retries once when multiquery returns empty output", async () => {
    const chat = vi.fn(async () => (chat.mock.calls.length === 1 ? '[]' : '["cache eviction", "缓存淘汰"]'));
    const out = await expandQuery("retry-multiquery-empty", { mode: "multiquery", client: { chat } });
    expect(out).toEqual({ mode: "multiquery", variants: ["cache eviction", "缓存淘汰"] });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(chat.mock.calls[0]?.[0]).toMatchObject({ label: "wiki-rewrite-multiquery" });
    expect(chat.mock.calls[1]?.[0]).toMatchObject({ label: "wiki-rewrite-multiquery" });
  });

  it("rewriteFromLlmConfig defaults to legacy keywords and passes hyde/multiquery mode through", () => {
    expect(rewriteFromLlmConfig({ ...llm, baseUrl: "https://x/v1", apiKey: "k" })?.mode).toBe("keywords");
    expect(rewriteFromLlmConfig({ ...llm, baseUrl: "https://x/v1", apiKey: "k" })?.timeoutMs).toBe(1500);
    expect(rewriteFromLlmConfig({ ...llm, baseUrl: "https://x/v1", apiKey: "k", rewriteMode: "hyde" })?.mode).toBe("hyde");
    expect(
      rewriteFromLlmConfig({ ...llm, baseUrl: "https://x/v1", apiKey: "k", rewriteMode: "hyde" })?.timeoutMs,
    ).toBe(8000);
    expect(
      rewriteFromLlmConfig({ ...llm, baseUrl: "https://x/v1", apiKey: "k", rewriteMode: "multiquery" })?.mode,
    ).toBe("multiquery");
    expect(
      rewriteFromLlmConfig({ ...llm, baseUrl: "https://x/v1", apiKey: "k", rewriteMode: "multiquery" })?.timeoutMs,
    ).toBe(8000);
    // Explicit LLM_REWRITE_TIMEOUT_MS still wins in every mode.
    expect(
      rewriteFromLlmConfig({ ...llm, baseUrl: "https://x/v1", apiKey: "k", rewriteMode: "hyde", rewriteTimeoutMs: 2500 })?.timeoutMs,
    ).toBe(2500);
    expect(
      rewriteFromLlmConfig({ ...llm, baseUrl: "https://x/v1", apiKey: "k", rewriteMode: "hyde", rewriteMaxOutputTokens: 8192 })
        ?.maxOutputTokens,
    ).toBe(8192);
    expect(
      rewriteFromLlmConfig({ ...llm, baseUrl: "https://x/v1", apiKey: "k" })?.weightedFusion,
    ).toBe(false);
    expect(
      rewriteFromLlmConfig({ ...llm, baseUrl: "https://x/v1", apiKey: "k", rewriteWeightedFusion: true })
        ?.weightedFusion,
    ).toBe(true);
    expect(
      rewriteFromLlmConfig({ ...llm, baseUrl: "https://x/v1", apiKey: "k", rewriteKeywordsSource: "llm" })
        ?.keywordsSource,
    ).toBe("llm");
    expect(
      rewriteFromLlmConfig({ ...llm, baseUrl: "https://x/v1", apiKey: "k" })?.keywordsSource,
    ).toBe("deterministic");
  });

  it("generates deterministic English tokens and CJK 2-4grams with stopword filtering", () => {
    const tokens = deterministicKeywords("LRU 缓存如何设计");
    expect(tokens.slice(0, 7)).toEqual(["lru", "缓存", "存如", "何设", "设计", "缓存如", "存如何"]);
    expect(tokens).toContain("如何设计");
    expect(tokens).not.toContain("缓存如何设计extra");
    // Both endpoints are stopwords → every gram of this CJK run is skipped.
    expect(deterministicKeywords("的了在 A_B-2 a_b-2")).toEqual(["a_b-2"]);
    const many = deterministicKeywords(
      "a1 b2 c3 d4 e5 f6 g7 h8 i9 j10 k11 l12 m13 n14",
    );
    expect(many).toHaveLength(12);
    expect(new Set(many).size).toBe(many.length);
  });
});
