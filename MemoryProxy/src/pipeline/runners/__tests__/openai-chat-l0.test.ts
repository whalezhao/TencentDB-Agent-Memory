import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG } from "../../../config.js";
import type { ProxyConfig } from "../../../types.js";

vi.mock("../../../tdai/recorder.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../tdai/recorder.js")>();
  return {
    ...actual,
    recordTdaiTurn: vi.fn(),
  };
});

import { recordTdaiTurn } from "../../../tdai/recorder.js";
import { runOpenaiChatPipeline } from "../openai-chat.js";

const recordTdaiTurnMock = vi.mocked(recordTdaiTurn);

function buildConfig(): ProxyConfig {
  return {
    ...DEFAULT_CONFIG,
    server: { ...DEFAULT_CONFIG.server, forwardTimeoutMs: 5_000 },
    upstream: {
      ...DEFAULT_CONFIG.upstream,
      url: "https://upstream.test/v1/chat/completions",
      apiKey: "upstream-key",
    },
    creditPricing: {
      models: [
        {
          name: "test-model",
          modelName: "test-model",
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
        },
      ],
    },
    tdai: {
      ...DEFAULT_CONFIG.tdai,
      enabled: true,
      endpoint: "http://tdai.test",
      memory: {
        ...DEFAULT_CONFIG.tdai.memory,
        enabled: true,
        writeL0: true,
        timeoutMs: 50,
      },
    },
    extraction: { enabled: true, extractors: ["tdai-memory"] },
  };
}

function buildApp(config: ProxyConfig): Hono {
  const app = new Hono();
  app.post("/v1/chat/completions", (c) => runOpenaiChatPipeline(c, config));
  return app;
}

const UPSTREAM_BODY = {
  id: "chatcmpl-test",
  object: "chat.completion",
  model: "test-model",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "hello from upstream" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
};

describe("openai-chat non-stream L0 write failure", () => {
  let stderrSpy: {
    mockRestore: () => void;
    mock: { calls: readonly (readonly unknown[])[] };
  };

  beforeEach(() => {
    recordTdaiTurnMock.mockReset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(UPSTREAM_BODY), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-request-id": "upstream-req-1",
        },
      })),
    );
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    stderrSpy.mockRestore();
  });

  it.each([
    ["AbortError", new DOMException("This operation was aborted", "AbortError")],
    ["TimeoutError", new DOMException("The operation was aborted due to timeout", "TimeoutError")],
  ])("returns upstream 200 when recordTdaiTurn rejects with %s and logs TDAI_L0", async (_name, err) => {
    recordTdaiTurnMock.mockRejectedValueOnce(err);

    const res = await buildApp(buildConfig()).request("/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-key",
        "x-session-id": "sess-l0-failure",
      },
      body: JSON.stringify({
        model: "test-model",
        stream: false,
        messages: [{ role: "user", content: "hello" }],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    expect(body.choices?.[0]?.message?.content).toBe("hello from upstream");

    expect(recordTdaiTurnMock).toHaveBeenCalledTimes(1);
    const stderrText = stderrSpy.mock.calls
      .map((call) => String(call[0]))
      .join("");
    expect(stderrText).toContain("TDAI_L0");
    expect(stderrText).toContain(err.message);
  }, 30_000);
});
