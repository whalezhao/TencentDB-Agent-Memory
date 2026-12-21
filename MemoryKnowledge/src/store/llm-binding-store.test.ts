import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDb } from "../db/client.js";
import { createLlmBindingStore, resolveLlmConfig, type LlmBindingRow } from "./llm-binding-store.js";
import type { LlmConfig } from "../config.js";

const fallback: LlmConfig = {
  mode: "custom",
  protocol: "openai",
  provider: "custom",
  apiKey: "global-chat-key",
  model: "chat-model",
  baseUrl: "https://chat.example/v1",
  maxTokens: 1000,
  timeoutMs: 1000,
  embeddingBaseUrl: "https://embed.global/v1",
  embeddingApiKey: "global-embed-key",
  embeddingModel: "global-embed-model",
  embeddingDimensions: 1536,
  embeddingTimeoutMs: 12_345,
  embeddingBatchSize: 7,
  rerankEnabled: true,
  rerankBaseUrl: "https://rerank.global/v1",
  rerankApiKey: "global-rerank-key",
  rerankModel: "global-rerank-model",
  rerankTimeoutMs: 1800,
  rerankTopN: 20,
};

function binding(overrides: Partial<LlmBindingRow> = {}): LlmBindingRow {
  return {
    service_id: "svc-1",
    mode: "byo",
    proxy_base_url: null,
    api_key: "byo-key",
    base_url: "https://byo.example/v1",
    embedding_base_url: null,
    embedding_api_key: null,
    embedding_model: null,
    embedding_dimensions: null,
    enabled: true,
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("resolveLlmConfig embedding isolation", () => {
  it("falls back to the global embedding profile when the binding does not override the base URL", () => {
    const cfg = resolveLlmConfig("svc-1", binding(), fallback);
    expect(cfg.embeddingBaseUrl).toBe("https://embed.global/v1");
    expect(cfg.embeddingApiKey).toBe("global-embed-key");
    expect(cfg.embeddingModel).toBe("global-embed-model");
    expect(cfg.embeddingDimensions).toBe(1536);
    expect(cfg.embeddingTimeoutMs).toBe(12_345);
    expect(cfg.embeddingBatchSize).toBe(7);
  });

  it("uses only the binding's key when it overrides the embedding base URL", () => {
    const cfg = resolveLlmConfig(
      "svc-1",
      binding({
        embedding_base_url: "https://embed.binding/v1",
        embedding_api_key: "binding-embed-key",
        embedding_model: "binding-embed-model",
        embedding_dimensions: 8,
      }),
      fallback,
    );
    expect(cfg.embeddingBaseUrl).toBe("https://embed.binding/v1");
    expect(cfg.embeddingApiKey).toBe("binding-embed-key");
    expect(cfg.embeddingModel).toBe("binding-embed-model");
    expect(cfg.embeddingDimensions).toBe(8);
    expect(cfg.embeddingTimeoutMs).toBe(12_345);
    expect(cfg.embeddingBatchSize).toBe(7);
  });

  it("never leaks the global embedding key/model when the binding base URL has no own key/model", () => {
    const cfg = resolveLlmConfig(
      "svc-1",
      binding({
        embedding_base_url: "https://embed.binding/v1",
        embedding_api_key: null,
        embedding_model: null,
      }),
      fallback,
    );
    expect(cfg.embeddingBaseUrl).toBe("https://embed.binding/v1");
    expect(cfg.embeddingApiKey).toBe("");
    // Missing model means embeddingFromLlmConfig() returns null → silent BM25.
    expect(cfg.embeddingModel).toBe("");
    expect(cfg.embeddingDimensions).toBeUndefined();
  });

  it("uses the binding's embedding profile in proxy mode (not the proxy chat key)", () => {
    const cfg = resolveLlmConfig(
      "svc-1",
      binding({
        mode: "proxy",
        proxy_base_url: "https://proxy.example",
        api_key: "proxy-chat-key",
        base_url: null,
        embedding_base_url: "https://embed.binding/v1",
        embedding_api_key: "binding-embed-key",
        embedding_model: "binding-embed-model",
      }),
      fallback,
    );
    expect(cfg.baseUrl).toBe("https://proxy.example/proxy/svc-1/v1");
    expect(cfg.apiKey).toBe("proxy-chat-key");
    expect(cfg.embeddingApiKey).toBe("binding-embed-key");
    expect(cfg.embeddingModel).toBe("binding-embed-model");
  });

  it("uses the global embedding profile when the binding is disabled", () => {
    const cfg = resolveLlmConfig(
      "svc-1",
      binding({
        enabled: false,
        embedding_base_url: "https://embed.binding/v1",
        embedding_api_key: "binding-embed-key",
      }),
      fallback,
    );
    expect(cfg.embeddingBaseUrl).toBe("https://embed.global/v1");
    expect(cfg.embeddingApiKey).toBe("global-embed-key");
  });
});

describe("resolveLlmConfig rerank isolation", () => {
  it("uses the global rerank profile when binding does not override rerank", () => {
    const cfg = resolveLlmConfig("svc-1", binding(), fallback);
    expect(cfg.rerankEnabled).toBe(true);
    expect(cfg.rerankBaseUrl).toBe("https://rerank.global/v1");
    expect(cfg.rerankApiKey).toBe("global-rerank-key");
    expect(cfg.rerankModel).toBe("global-rerank-model");
    expect(cfg.rerankTimeoutMs).toBe(1800);
    expect(cfg.rerankTopN).toBe(20);
  });

  it("uses only the binding's rerank key/model when it overrides the endpoint", () => {
    const cfg = resolveLlmConfig(
      "svc-1",
      binding({
        rerank_base_url: "https://rerank.binding/v1",
        rerank_api_key: "binding-rerank-key",
        rerank_model: "binding-rerank-model",
      }),
      fallback,
    );
    expect(cfg.rerankBaseUrl).toBe("https://rerank.binding/v1");
    expect(cfg.rerankApiKey).toBe("binding-rerank-key");
    expect(cfg.rerankModel).toBe("binding-rerank-model");
    expect(cfg.rerankTimeoutMs).toBe(1800);
  });

  it("never borrows the global rerank key/model when the binding endpoint has none", () => {
    const cfg = resolveLlmConfig(
      "svc-1",
      binding({
        rerank_base_url: "https://rerank.binding/v1",
        rerank_api_key: null,
        rerank_model: null,
      }),
      fallback,
    );
    expect(cfg.rerankBaseUrl).toBe("https://rerank.binding/v1");
    expect(cfg.rerankApiKey).toBe("");
    expect(cfg.rerankModel).toBe("");
  });

  it("respects explicit rerank_enabled=false on the binding and ignores sidecar when binding disabled", () => {
    const off = resolveLlmConfig(
      "svc-1",
      binding({ rerank_base_url: "https://rerank.binding/v1", rerank_model: "m", rerank_enabled: false }),
      fallback,
    );
    expect(off.rerankEnabled).toBe(false);
    const disabledBinding = resolveLlmConfig(
      "svc-1",
      binding({ enabled: false, rerank_base_url: "https://rerank.binding/v1", rerank_model: "m" }),
      fallback,
    );
    expect(disabledBinding.rerankBaseUrl).toBe("https://rerank.global/v1");
    expect(disabledBinding.rerankApiKey).toBe("global-rerank-key");
  });
});

describe("rerank sidecar store", () => {
  function setup(path: string) {
    const { db, raw } = createDb({ path: ":memory:" });
    const store = createLlmBindingStore(db, { rerankSidecarPath: path });
    return { store, raw };
  }

  it("drops the old key when base_url changes, clears on explicit null, and keeps on same endpoint", () => {
    const dir = mkdtempSync(join(tmpdir(), "llm-sidecar-"));
    const path = join(dir, "llm-bindings.json");
    const { store, raw } = setup(path);
    try {
      store.upsert("svc-1", { mode: "byo", rerank_base_url: "https://a/v1", rerank_api_key: "key-a", rerank_model: "m" });
      expect(store.get("svc-1")?.rerank_api_key).toBe("key-a");

      // Changing only base_url must not carry the old key over.
      store.upsert("svc-1", { mode: "byo", rerank_base_url: "https://b/v1" });
      expect(store.get("svc-1")?.rerank_base_url).toBe("https://b/v1");
      expect(store.get("svc-1")?.rerank_api_key).toBeNull();

      // Same base_url without api_key preserves the existing key.
      store.upsert("svc-1", { mode: "byo", rerank_api_key: "key-b" });
      store.upsert("svc-1", { mode: "byo", rerank_model: "m2" });
      expect(store.get("svc-1")?.rerank_api_key).toBe("key-b");

      // Explicit null or empty string clears.
      store.upsert("svc-1", { mode: "byo", rerank_api_key: null });
      expect(store.get("svc-1")?.rerank_api_key).toBeNull();
      store.upsert("svc-1", { mode: "byo", rerank_api_key: "key-c" });
      store.upsert("svc-1", { mode: "byo", rerank_api_key: "" });
      expect(store.get("svc-1")?.rerank_api_key).toBeNull();

      // File is private and left without temp files.
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    } finally {
      raw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not write the sidecar when the DB upsert fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "llm-sidecar-dbfail-"));
    const path = join(dir, "llm-bindings.json");
    const { store, raw } = setup(path);
    try {
      raw.exec(
        "CREATE TRIGGER fail_llm_binding BEFORE INSERT ON llm_binding BEGIN SELECT RAISE(ABORT, 'boom'); END;",
      );
      expect(() =>
        store.upsert("svc-1", {
          mode: "byo",
          rerank_base_url: "https://a/v1",
          rerank_api_key: "key-a",
          rerank_model: "m",
        }),
      ).toThrow(/boom/);
      expect(existsSync(path)).toBe(false);
    } finally {
      raw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the in-memory copy when sidecar writes fail", () => {
    const dir = mkdtempSync(join(tmpdir(), "llm-sidecar-bad-"));
    // Point the sidecar at a directory so rename over it fails.
    const badPath = join(dir, "as-dir");
    const { store, raw } = setup(badPath);
    try {
      store.upsert("svc-1", { mode: "byo", rerank_base_url: "https://a/v1", rerank_api_key: "key-a" });
      expect(store.get("svc-1")?.rerank_api_key).toBe("key-a");
      expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
      // Subsequent reads of another instance still see the in-memory copy of this one.
      expect(store.get("svc-1")?.rerank_base_url).toBe("https://a/v1");
    } finally {
      raw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveLlmConfig keyword gate settings", () => {
  it("preserves keyword fusion gate settings on resolved bindings", () => {
    const cfg = resolveLlmConfig("svc-1", binding(), {
      ...fallback,
      rewriteKeywordFusion: false,
      rewriteKeywordGateScore: 7,
      rewriteBaseWeight: 1.5,
      rewriteKeywordWeight: 2,
      rewriteProtectTop1: false,
      hybridKeywordsFusion: true,
      hybridKeywordsWeight: 0.5,
      hybridKeywordsCandidates: true,
      entityPprRerank: true,
      entityPprRerankCandidates: 9,
      entityPprSeedFloor: 0.2,
      entityPprPageScale: 2,
      entityPprEntityScale: 3,
    });
    expect(cfg.rewriteKeywordFusion).toBe(false);
    expect(cfg.rewriteKeywordGateScore).toBe(7);
    expect(cfg.rewriteBaseWeight).toBe(1.5);
    expect(cfg.rewriteKeywordWeight).toBe(2);
    expect(cfg.rewriteProtectTop1).toBe(false);
    expect(cfg.hybridKeywordsFusion).toBe(true);
    expect(cfg.hybridKeywordsWeight).toBe(0.5);
    expect(cfg.hybridKeywordsCandidates).toBe(true);
    expect(cfg.entityPprRerank).toBe(true);
    expect(cfg.entityPprRerankCandidates).toBe(9);
    expect(cfg.entityPprSeedFloor).toBe(0.2);
    expect(cfg.entityPprPageScale).toBe(2);
    expect(cfg.entityPprEntityScale).toBe(3);
  });
});
