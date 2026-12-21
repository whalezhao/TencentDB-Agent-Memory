import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWikiRoutes } from "./wiki.js";
import type { LlmConfig } from "../config.js";

function llm(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    mode: "custom",
    protocol: "openai",
    provider: "custom",
    apiKey: "{{SECRET_KEY}}",
    model: "chat-model",
    baseUrl: "http://127.0.0.1:1/v1",
    maxTokens: 200,
    timeoutMs: 1000,
    answerTimeoutMs: 1500,
    ...overrides,
  };
}

const searchResult = {
  path: "wiki/concepts/cache.md",
  title: "Cache",
  snippet: "Cache stores hot data.",
  score: 1,
  type: "concept",
  evidence: [{ file: "cache.md", start_line: 2, end_line: 4, quote: "A cache stores hot data with LRU eviction." }],
};

function makeApp(searchImpl: ReturnType<typeof vi.fn>, llmConfig: LlmConfig, status = "ready") {
  const app = createWikiRoutes({
    wikiService: { getById: () => ({ status }) } as never,
    wikiMgr: { search: searchImpl, backfillEntityGraph: vi.fn() } as never,
    publicBaseUrl: "",
    resolveLlm: () => llmConfig,
  });
  return app;
}

async function post(app: ReturnType<typeof makeApp>, path: string, body: unknown) {
  return app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-tdai-service-id": "svc-1" },
    body: JSON.stringify(body),
  });
}

let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

describe("POST /v3/wiki/answer", () => {
  it("validates question and wiki_id", async () => {
    const search = vi.fn();
    const app = makeApp(search, llm());
    expect((await post(app, "/answer", { wiki_id: "wiki-1" })).status).toBe(400);
    expect((await post(app, "/answer", { question: "q" })).status).toBe(400);
    expect((await post(app, "/answer", { wiki_id: "wiki-1", question: "q", max_evidence: 99 })).status).toBe(400);
  });

  it("returns insufficient_evidence for a non-ready wiki without retrieval", async () => {
    const search = vi.fn();
    const app = makeApp(search, llm(), "processing");
    const res = await post(app, "/answer", { wiki_id: "wiki-1", question: "缓存策略？" });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.insufficient_evidence).toBe(true);
    expect(json.data.degraded).toBe(true);
    expect(json.data.degraded_reason).toBe("wiki_not_ready");
    expect(search).not.toHaveBeenCalled();
  });

  it("returns insufficient_evidence with evidence only when retrieval finds nothing", async () => {
    const search = vi.fn(async () => ({ results: [], links: [], count: 0 }));
    const app = makeApp(search, llm());
    const res = await post(app, "/answer", { wiki_id: "wiki-1", question: "不存在的问题" });
    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.insufficient_evidence).toBe(true);
    expect(json.data.citations).toEqual([]);
    expect(json.data.evidence).toEqual([]);
    expect(json.data.answer).toBe("");
  });

  it("degrades to evidence list when the LLM is unconfigured or fails", async () => {
    const search = vi.fn(async () => ({ results: [searchResult], links: [], count: 1 }));
    const app = makeApp(search, llm({ baseUrl: "", apiKey: "" }));
    const res = await post(app, "/answer", { wiki_id: "wiki-1", question: "缓存策略？" });
    const json = (await res.json()) as { data: Record<string, unknown> };
    expect(json.data.degraded).toBe(true);
    expect(json.data.degraded_reason).toBe("llm_unconfigured");
    expect(json.data.citations).toEqual([]);
    expect((json.data.evidence as unknown[]).length).toBe(1);
  });

  it("answers with parseable citations [1] and line ranges using a real LLM endpoint", async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion",
            created: 1,
            model: "chat-model",
            choices: [{ index: 0, message: { role: "assistant", content: "缓存用 LRU 淘汰 [1]。" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const search = vi.fn(async () => ({ results: [searchResult], links: [], count: 1 }));
    const app = makeApp(search, llm({ baseUrl: `http://127.0.0.1:${port}/v1` }));
    const res = await post(app, "/answer", { wiki_id: "wiki-1", question: "缓存淘汰策略？", max_evidence: 3 });
    const json = (await res.json()) as { data: Record<string, any> };
    expect(json.data.answer).toContain("[1]");
    expect(json.data.insufficient_evidence).toBe(false);
    expect(json.data.citations[0]).toMatchObject({
      index: 1,
      source_file: "cache.md",
      start_line: 2,
      end_line: 4,
    });
    expect(json.data.cited_indices).toEqual([1]);
    expect(json.data.timings.totalMs).toBeGreaterThanOrEqual(0);
  });

  it("rejects questions over the length cap before retrieval", async () => {
    const search = vi.fn(async () => ({ results: [searchResult], links: [], count: 1 }));
    const app = makeApp(search, llm());
    const res = await post(app, "/answer", { wiki_id: "wiki-1", question: "x".repeat(4001) });
    expect(res.status).toBe(400);
    expect(search).not.toHaveBeenCalled();
  });

  it("treats /backfill-entities as 409 unless the wiki is ready", async () => {
    const backfill = vi.fn(async () => ({ totalSources: 0 }));
    const app = createWikiRoutes({
      wikiService: { getById: () => ({ status: "building" }) } as never,
      wikiMgr: { backfillEntityGraph: backfill } as never,
      publicBaseUrl: "",
      resolveLlm: () => llm(),
    });
    const res = await post(app, "/backfill-entities", { wiki_id: "wiki-1" });
    expect(res.status).toBe(409);
    expect(backfill).not.toHaveBeenCalled();
  });

  it("maps manager busy errors to 409 and allows retry after release", async () => {
    let resolveFirst!: (v: unknown) => void;
    let busy = false;
    const first = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const backfill = vi.fn(async () => {
      if (busy) {
        throw Object.assign(new Error("busy"), { name: "WikiOperationBusyError" });
      }
      busy = true;
      try {
        return await first;
      } finally {
        busy = false;
      }
    });
    const app = createWikiRoutes({
      wikiService: { getById: () => ({ status: "ready" }) } as never,
      wikiMgr: { backfillEntityGraph: backfill } as never,
      publicBaseUrl: "",
      resolveLlm: () => llm(),
    });
    const r1 = post(app, "/backfill-entities", { wiki_id: "wiki-1" });
    await vi.waitFor(() => expect(backfill).toHaveBeenCalledTimes(1));
    const r2 = await post(app, "/backfill-entities", { wiki_id: "wiki-1" });
    expect(r2.status).toBe(409);
    resolveFirst({ totalSources: 1 });
    const done = await r1;
    expect(done.status).toBe(200);
    const r3 = await post(app, "/backfill-entities", { wiki_id: "wiki-1" });
    expect(r3.status).toBe(200);
  });

  it("clamps /backfill-entities timeout_ms and maps manager busy errors to 409", async () => {
    const backfill = vi.fn(async () => ({ totalSources: 0 }));
    const app = createWikiRoutes({
      wikiService: { getById: () => ({ status: "ready" }) } as never,
      wikiMgr: { backfillEntityGraph: backfill } as never,
      publicBaseUrl: "",
      resolveLlm: () => llm(),
    });
    const clamped = await post(app, "/backfill-entities", { wiki_id: "wiki-1", timeout_ms: 9_999_999 });
    expect(clamped.status).toBe(200);
    expect(backfill).toHaveBeenCalledWith("wiki-1", expect.anything(), expect.objectContaining({ timeoutMs: 600_000 }));

    const busyErr = Object.assign(new Error("busy"), { name: "WikiOperationBusyError", activeOperation: "ingest" });
    const busyApp = createWikiRoutes({
      wikiService: { getById: () => ({ status: "ready" }) } as never,
      wikiMgr: { backfillEntityGraph: vi.fn(async () => { throw busyErr; }) } as never,
      publicBaseUrl: "",
      resolveLlm: () => llm(),
    });
    const busy = await post(busyApp, "/backfill-entities", { wiki_id: "wiki-1" });
    expect(busy.status).toBe(409);
    const body = (await busy.json()) as { message?: string };
    expect(body.message).toContain("ingest");
  });

  it("allows on_busy=replace while ingest is active but rejects during backfill", async () => {
    const ingest = vi.fn(() => ({
      kind: "queued" as const,
      row: { wiki_id: "wiki-1", status: "building" },
    }));
    const service = {
      getById: () => ({ status: "ready", team_id: "team-1" }),
      rawLs: () => [{ name: "a.md" }],
      ingest,
    };
    const appWith = (active: "ingest" | "backfill") =>
      createWikiRoutes({
        wikiService: service as never,
        wikiMgr: {
          getActiveOperation: () => active,
          isOperationBusy: () => true,
          backfillEntityGraph: vi.fn(),
        } as never,
        publicBaseUrl: "",
        resolveLlm: () => llm(),
      });

    const replaced = await post(appWith("ingest"), "/ingest", { wiki_id: "wiki-1", on_busy: "replace" });
    expect(replaced.status).toBe(202);
    expect(ingest).toHaveBeenCalledWith("svc-1", "team-1", "wiki-1", undefined, { onBusy: "replace" });

    ingest.mockClear();
    const blocked = await post(appWith("backfill"), "/ingest", { wiki_id: "wiki-1", on_busy: "replace" });
    expect(blocked.status).toBe(409);
    expect(ingest).not.toHaveBeenCalled();

    const rejected = await post(appWith("ingest"), "/ingest", { wiki_id: "wiki-1" });
    expect(rejected.status).toBe(409);
  });
});
