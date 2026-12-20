import { describe, expect, it, vi } from "vitest";
import { createWikiRoutes } from "./wiki.js";
import type { LlmConfig } from "../config.js";

const llm: LlmConfig = {
  mode: "custom",
  protocol: "openai",
  provider: "custom",
  apiKey: "chat-key",
  model: "chat",
  baseUrl: "https://chat.example/v1",
  maxTokens: 100,
  timeoutMs: 100,
  embeddingBaseUrl: "https://embed.example/v1",
  embeddingApiKey: "embed-key",
  embeddingModel: "embed-model",
};

function makeApp(row: { status: string } | null) {
  const reindex = vi.fn(async () => ({
    pages: 3,
    edges: 2,
    brokenLinks: 1,
    orphanPages: 0,
  }));
  const app = createWikiRoutes({
    wikiService: { getById: () => row } as never,
    wikiMgr: { reindex } as never,
    publicBaseUrl: "",
    resolveLlm: () => llm,
  });
  return { app, reindex };
}

async function post(app: ReturnType<typeof makeApp>["app"], body: unknown, withHeader = true) {
  return app.request("/reindex", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(withHeader ? { "x-tdai-service-id": "svc-1" } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("POST /v3/wiki/reindex", () => {
  it("requires the service-id header and a valid wiki_id", async () => {
    const { app } = makeApp({ status: "ready" });
    expect((await post(app, { wiki_id: "wiki-1" }, false)).status).toBe(400);
    expect((await post(app, { wiki_id: "../bad" })).status).toBe(400);
  });

  it("returns 404 for unknown wiki and 409 while building", async () => {
    expect((await post(makeApp(null).app, { wiki_id: "wiki-1" })).status).toBe(404);
    expect((await post(makeApp({ status: "processing" }).app, { wiki_id: "wiki-1" })).status).toBe(409);
  });

  it("reindexes with the per-service embedding profile and honors with_embedding=false", async () => {
    const ready = makeApp({ status: "ready" });
    const res = await post(ready.app, { wiki_id: "wiki-1" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { embedding_used: boolean; page_count: number } };
    expect(body.data).toMatchObject({ embedding_used: true, page_count: 3 });
    expect(ready.reindex).toHaveBeenCalledWith("wiki-1", expect.objectContaining({
      baseUrl: "https://embed.example/v1",
      apiKey: "embed-key",
      model: "embed-model",
    }));

    const noEmbed = makeApp({ status: "ready" });
    const res2 = await post(noEmbed.app, { wiki_id: "wiki-1", with_embedding: false });
    expect(res2.status).toBe(200);
    expect((await res2.json() as { data: { embedding_used: boolean } }).data.embedding_used).toBe(false);
    expect(noEmbed.reindex).toHaveBeenCalledWith("wiki-1", null);
  });
});