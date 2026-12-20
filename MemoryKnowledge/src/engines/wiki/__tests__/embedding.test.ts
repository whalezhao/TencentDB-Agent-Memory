import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { embedTexts, type EmbeddingConfig } from "../embedding.js";

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startServer(handler: (body: string, count: number, res: import("node:http").ServerResponse) => void) {
  let count = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => handler(body, count++, res));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return `http://127.0.0.1:${port}/v1`;
}

function config(baseUrl: string, extra: Partial<EmbeddingConfig> = {}): EmbeddingConfig {
  return { baseUrl, model: "mock", ...extra };
}

describe("embedTexts", () => {
  it("truncates each input to maxInputChars while preserving result count", async () => {
    const seen: number[] = [];
    const baseUrl = await startServer((body, _n, res) => {
      const json = JSON.parse(body) as { input: string[] };
      seen.push(...json.input.map((s) => s.length));
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          data: json.input.map((_t, index) => ({ index, embedding: [1, 0, 0] })),
        }),
      );
    });
    const out = await embedTexts(config(baseUrl, { maxInputChars: 5 }), ["abcdefghij", "xy"]);
    expect(seen).toEqual([5, 2]);
    expect(out).toHaveLength(2);
  });

  it("creates a fresh timeout signal for the retry attempt", async () => {
    const baseUrl = await startServer((body, count, res) => {
      const json = JSON.parse(body) as { input: string[] };
      const reply = () => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ data: json.input.map((_t, index) => ({ index, embedding: [1, 0, 0] })) }));
      };
      if (count === 0) {
        const timer = setTimeout(reply, 5000);
        res.on("close", () => clearTimeout(timer));
      } else reply();
    });
    const out = await embedTexts(config(baseUrl, { timeoutMs: 2000 }), ["hello"]);
    expect(out).toHaveLength(1);
  }, 15_000);
});