import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extractSourceDetailed } from "../ingest-v2/index.js";
import { parseStructuredExtraction } from "../ingest-v2/structured.js";
import type { LlmClient } from "../ingest-v2/llm.js";

describe("parseStructuredExtraction", () => {
  it("parses the fenced JSON contract, including aliases and labels", () => {
    const out = parseStructuredExtraction(
      [
        "## Analysis",
        "1. **Entities**: Redis and Cache.",
        "```json",
        JSON.stringify({
          entities: [
            { name: "Redis", type: "entity", aliases: ["Redis Cache"] },
            { name: "Cache", type: "concept" },
          ],
          relations: [{ source: "Redis Cache", target: "Cache", label: "implements", kind: "uses" }],
        }),
        "```",
      ].join("\n"),
    );
    expect(out.entities.map((e) => e.name)).toEqual(["Redis", "Cache"]);
    expect(out.entities[0].aliases).toEqual(["Redis Cache"]);
    expect(out.relations).toEqual([
      { source: "Redis Cache", target: "Cache", label: "implements", kind: "uses" },
    ]);
  });

  it("falls back to markdown Entities / Cross-References and never throws", () => {
    const out = parseStructuredExtraction(
      [
        "2. **Entities**:",
        "- **Redis** — in-memory store",
        "- Cache",
        "5. **Suggested Cross-References**:",
        "- Redis → Cache",
        "- [[Cache]] ↔ [[Eviction]]",
      ].join("\n"),
    );
    expect(out.entities.map((e) => e.name)).toEqual(["Redis", "Cache"]);
    expect(out.relations).toEqual(
      expect.arrayContaining([
        { source: "Redis", target: "Cache", label: "related", kind: "related" },
      ]),
    );
    expect(parseStructuredExtraction("")).toEqual({ entities: [], relations: [] });
    expect(parseStructuredExtraction("no structured output here")).toEqual({ entities: [], relations: [] });
  });
});

describe("extractSourceDetailed", () => {
  it("records chunk line ranges and page ids, plus structured extraction", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-extract-"));
    const sources = join(root, "raw", "sources");
    mkdirSync(sources, { recursive: true });
    const sourceText = ["# Cache", "", "A cache stores hot data.", "", "## Eviction", "", "LRU removes old entries."].join(
      "\n",
    );
    writeFileSync(join(sources, "cache.md"), sourceText);

    let analysisPrompt = "";
    const llm: LlmClient = {
      config: {
        protocol: "openai",
        baseUrl: "http://unused",
        apiKey: "x",
        model: "test",
        maxTokens: 1000,
        timeoutMs: 1000,
        stream: false,
      },
      async chat(params) {
        if (params.label?.startsWith("analysis:")) {
          analysisPrompt = params.prompt;
          return [
            "1. **Entities**: Cache and LRU.",
            "```json",
            JSON.stringify({
              entities: [
                { name: "Cache", aliases: ["缓存"] },
                { name: "Eviction" },
              ],
              relations: [{ source: "Cache", target: "Eviction", label: "has_policy", kind: "part_of" }],
            }),
            "```",
          ].join("\n");
        }
        return [
          '<<<FILE path="wiki/concepts/cache.md">>>',
          "---",
          "type: concept",
          "title: Cache",
          "---",
          "",
          "Cache overview.",
          "<<<END>>>",
        ].join("\n");
      },
    };

    try {
      const detail = await extractSourceDetailed(root, join(sources, "cache.md"), {}, [], {
        llm,
        sourceName: "cache.md",
      });
      expect(analysisPrompt).toContain("cache.md");
      expect(detail.candidates.has("wiki/concepts/cache.md")).toBe(true);
      expect(detail.chunks).toHaveLength(1);
      expect(detail.chunks[0]).toMatchObject({
        sourceFile: "cache.md",
        chunkIndex: 0,
        startLine: 1,
        endLine: 7,
        pageIds: ["concepts/cache"],
      });
      expect(detail.chunks[0].text).toContain("LRU removes old entries.");
      expect(detail.extractions[0].relations[0]).toMatchObject({ label: "has_policy", kind: "part_of" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});