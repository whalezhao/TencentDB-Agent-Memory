import { describe, expect, it } from "vitest";
import { rewriteFromLlmConfig, rewriteQuery } from "../query-rewrite.js";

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
});
