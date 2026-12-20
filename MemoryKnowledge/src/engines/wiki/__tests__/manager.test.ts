import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildEntityEdges, createWikiSourceManager, selectIngestArtifacts } from "../manager.js";
import { buildPage } from "../ingest-v2/frontmatter.js";
import {
  evictWikiDb,
  readEntityEdges,
  readPageChunks,
  sha256Bytes,
  withWriteDb,
  writeEntityEdges,
  writePageChunks,
} from "../index-db.js";
import type { WikiPage } from "../types.js";
import type { ChunkExtraction } from "../ingest-v2/index.js";

describe("createWikiSourceManager", () => {
  it("fills Louvain communities and graph stats", () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-mgr-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-data-"));
    const concepts = join(root, "wiki", "concepts");
    mkdirSync(concepts, { recursive: true });
    writeFileSync(
      join(concepts, "a.md"),
      buildPage({ type: "concept", title: "Alpha" }, "See [[concepts/b]] and [[missing]]."),
    );
    writeFileSync(
      join(concepts, "b.md"),
      buildPage({ type: "concept", title: "Beta" }, "See [[concepts/a]]."),
    );
    writeFileSync(join(concepts, "c.md"), buildPage({ type: "concept", title: "Gamma" }, "No links."));

    const mgr = createWikiSourceManager(dataDir);
    try {
      const state = mgr.register({ name: "w", path: root });

      expect(state.graphStats).toEqual({ pages: 3, edges: 2, brokenLinks: 1, orphanPages: 1 });

      const g = mgr.graph("w");
      expect(g.nodes).toHaveLength(3);
      expect(g.communities.reduce((n, c) => n + c.nodeCount, 0)).toBe(3);
      const community = (id: string) => g.nodes.find((node) => node.id === id)!.community;
      expect(community("concepts/a")).toBe(community("concepts/b"));
    } finally {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("returns source evidence (file + 1-based lines + quote) after reindex", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-evidence-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-data-"));
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    writeFileSync(
      join(sources, "cache.md"),
      ["## Cache", "", "A cache stores hot data.", "", "## Eviction", "", "LRU evicts the least recently used entries."].join("\n"),
    );
    writeFileSync(
      join(concepts, "cache.md"),
      buildPage(
        { type: "concept", title: "Cache", sources: ["cache.md"] },
        "Cache overview. LRU eviction keeps the working set bounded.",
      ),
    );

    const mgr = createWikiSourceManager(dataDir);
    try {
      mgr.register({ name: "w", path: root });
      await mgr.reindex("w");
      const res = await mgr.search("w", "LRU eviction");

      expect(res.count).toBe(1);
      expect(res.results[0].title).toBe("Cache");
      expect(res.results[0].snippet).toContain("LRU");
      expect(res.results[0].evidence?.[0]).toMatchObject({
        file: "cache.md",
        start_line: 1,
        end_line: 7,
      });
      expect(res.results[0].evidence?.[0].quote).toContain("LRU");
    } finally {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("skips unchanged sources and does not rewrite the index", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-incremental-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-data-"));
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    const sourceText = "## Cache\n\nA cache stores hot data.";
    writeFileSync(join(sources, "cache.md"), sourceText);
    writeFileSync(
      join(concepts, "cache.md"),
      buildPage({ type: "concept", title: "Cache", sources: ["cache.md"] }, "Cache overview."),
    );

    const mgr = createWikiSourceManager(dataDir);
    try {
      // init creates the structural pages (index/schema/purpose) so ingest's
      // index.md rebuild does not change the page set and hide the fast path.
      mgr.init({ name: "w", path: root });
      const bytes = Buffer.from(sourceText);
      withWriteDb(root, (db) => {
        db.prepare(
          `INSERT OR REPLACE INTO source(filename, sha256, size, status, created_at, updated_at)
           VALUES ('cache.md', ?, ?, 'ingested', ?, ?)`,
        ).run(sha256Bytes(bytes), bytes.length, new Date().toISOString(), new Date().toISOString());
        db.prepare("UPDATE page_meta SET title = 'SENTINEL' WHERE page_id = 'concepts/cache'").run();
      });
      evictWikiDb("w");

      // All sources are unchanged and already ingested → no LLM call, no rewrite.
      await mgr.ingest("w", {});
      const cacheNode = mgr.graph("w").nodes.find((n) => n.id === "concepts/cache");
      expect(cacheNode?.label).toBe("SENTINEL");
      expect(mgr.get("w")?.status).toBe("ready");
    } finally {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("verifies the index on startup instead of rewriting it", () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-startup-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-data-"));
    const concepts = join(root, "wiki", "concepts");
    mkdirSync(concepts, { recursive: true });
    writeFileSync(join(concepts, "a.md"), buildPage({ type: "concept", title: "Alpha" }, "Alpha."));

    const mgr1 = createWikiSourceManager(dataDir);
    try {
      mgr1.register({ name: "w", path: root });
      // Tag the persisted read model. A startup rebuild would overwrite it.
      withWriteDb(root, (db) => {
        db.prepare("UPDATE page_meta SET title = 'SENTINEL' WHERE page_id = 'concepts/a'").run();
      });
      evictWikiDb("w");

      const mgr2 = createWikiSourceManager(dataDir);
      try {
        const nodes = mgr2.graph("w").nodes;
        expect(nodes.map((n) => n.label)).toEqual(["SENTINEL"]);
      } finally {
        mgr2.remove("w");
      }
    } finally {
      evictWikiDb("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("incremental ingest failure isolation", () => {
  it("keeps previous chunk evidence when a source's LLM extraction fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-fail-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-data-"));
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, "cache.md"), "## Cache\n\nA cache stores hot data.");
    writeFileSync(
      join(concepts, "cache.md"),
      buildPage({ type: "concept", title: "Cache", sources: ["cache.md"] }, "Cache overview."),
    );

    const mgr = createWikiSourceManager(dataDir);
    try {
      mgr.init({ name: "w", path: root });
      await mgr.reindex("w");
      let before = 0;
      withWriteDb(root, (db) => {
        before = (db.prepare("SELECT COUNT(*) AS n FROM source_chunk").get() as { n: number }).n;
      });
      expect(before).toBeGreaterThan(0);

      // Change source bytes → re-ingest → LLM config missing apiKey → extraction fails.
      writeFileSync(join(sources, "cache.md"), "## Cache\n\nA cache stores hot data. v2");
      await expect(mgr.ingest("w", {})).rejects.toThrow(/failed to ingest/);

      let after = 0;
      withWriteDb(root, (db) => {
        after = (db.prepare("SELECT COUNT(*) AS n FROM source_chunk").get() as { n: number }).n;
      });
      expect(after).toBe(before);
      const res = await mgr.search("w", "cache stores");
      expect(res.results[0]?.evidence?.length).toBeGreaterThan(0);
    } finally {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("allMergeFailed source preserves evidence", () => {
  it("excludes all-merge-failed sources from invalidation and new artifacts", () => {
    const chunk = (sourceFile: string, pageId: string) => ({
      sourceFile,
      chunkIndex: 0,
      startLine: 1,
      endLine: 1,
      text: "evidence text",
      sha: `sha-${sourceFile}`,
      pageIds: [pageId],
    });
    const extraction = (sourceFile: string): ChunkExtraction => ({
      sourceFile,
      chunkIndex: 0,
      sourceChunk: `${sourceFile}#0`,
      entities: [],
      relations: [],
    });
    const outcome = {
      processed: [
        { filename: "ok.md", sha256: "ok", size: 1, ok: true, error: null },
        { filename: "merge-failed.md", sha256: "fail", size: 1, ok: false, error: "all candidates merge failed" },
      ],
      chunks: [chunk("ok.md", "concepts/ok"), chunk("merge-failed.md", "concepts/old")],
      extractions: [extraction("ok.md"), extraction("merge-failed.md")],
    };

    const selected = selectIngestArtifacts(outcome);
    expect(selected.invalidateSources).toEqual(["ok.md"]);
    expect(selected.chunks.map((c) => c.sourceFile)).toEqual(["ok.md"]);
    expect(selected.extractions.map((e) => e.sourceFile)).toEqual(["ok.md"]);
  });
});

describe("buildEntityEdges", () => {
  const page = (id: string, title: string): WikiPage => ({
    id,
    title,
    type: "concept",
    path: `/tmp/${id}.md`,
    relPath: `wiki/${id}.md`,
    content: "",
    sources: [],
    links: [],
  });

  it("merges aliases to page ids and keeps labels/source attribution", () => {
    const extractions: ChunkExtraction[] = [
      {
        sourceFile: "redis.md",
        chunkIndex: 0,
        sourceChunk: "redis.md#0",
        entities: [
          { name: "Redis", aliases: ["Redis Cache"] },
          { name: "Cache", aliases: [] },
        ],
        relations: [{ source: "Redis Cache", target: "Cache", label: "uses", kind: "uses" }],
      },
    ];
    const edges = buildEntityEdges(
      [page("concepts/redis", "Redis"), page("concepts/cache", "Cache")],
      extractions,
    );
    expect(edges).toEqual([
      {
        source_id: "concepts/redis",
        target_id: "concepts/cache",
        label: "uses",
        kind: "uses",
        source_file: "redis.md",
        source_chunk: "redis.md#0",
        weight: 1,
      },
    ]);
  });

  it("drops relations whose endpoints have no page", () => {
    const extractions: ChunkExtraction[] = [
      {
        sourceFile: "x.md",
        chunkIndex: 0,
        sourceChunk: "x.md#0",
        entities: [],
        relations: [{ source: "Ghost", target: "Cache", label: "uses", kind: "uses" }],
      },
    ];
    expect(buildEntityEdges([page("concepts/cache", "Cache")], extractions)).toEqual([]);
  });
});

describe("hybrid search with an embedding endpoint", () => {
  it("recalls a synonym query that pure BM25 misses", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-hybrid-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-data-"));
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, "latency.md"), "## Latency\n\nLatency is the delay before a response.");
    writeFileSync(join(sources, "cache.md"), "## Cache\n\nA cache stores hot data.");
    writeFileSync(
      join(concepts, "latency.md"),
      buildPage({ type: "concept", title: "Latency", sources: ["latency.md"] }, "Latency overview."),
    );
    writeFileSync(
      join(concepts, "cache.md"),
      buildPage({ type: "concept", title: "Cache", sources: ["cache.md"] }, "Cache overview."),
    );

    // Deterministic mock embedding: Chinese synonym and English term share a vector.
    const server: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const json = JSON.parse(body || "{}") as { input?: string | string[] };
        const inputs = Array.isArray(json.input) ? json.input : [json.input ?? ""];
        const embedding = (text: string): number[] => {
          const t = text.toLowerCase();
          if (t.includes("延迟") || t.includes("latency") || t.includes("delay")) return [1, 0, 0];
          if (t.includes("缓存") || t.includes("cache")) return [0, 1, 0];
          return [0, 0, 1];
        };
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ data: inputs.map((t, index) => ({ index, embedding: embedding(t) })) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const embedding = { baseUrl: `http://127.0.0.1:${port}/v1`, model: "mock-embedding" };

    const mgr = createWikiSourceManager(dataDir);
    try {
      mgr.register({ name: "w", path: root });
      await mgr.reindex("w", embedding);

      const bm25 = await mgr.search("w", "延迟", 5, { embedding: null });
      expect(bm25.count).toBe(0);

      const hybrid = await mgr.search("w", "延迟", 5, { embedding });
      expect(hybrid.count).toBeGreaterThan(0);
      expect(hybrid.results[0].title).toBe("Latency");
      expect(hybrid.results[0].evidence?.[0].file).toBe("latency.md");
    } finally {
      mgr.remove("w");
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("legacy index evidence backfill", () => {
  it("fills page_chunk on first search so upgraded wikis return evidence immediately", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-backfill-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-data-"));
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, "cache.md"), "## Cache\n\nA cache stores hot data for fast reads.");
    writeFileSync(
      join(concepts, "cache.md"),
      buildPage({ type: "concept", title: "Cache", sources: ["cache.md"] }, "Cache stores hot data."),
    );

    const mgr = createWikiSourceManager(dataDir);
    try {
      mgr.register({ name: "w", path: root }); // index v2, no page_chunk yet
      const res = await mgr.search("w", "cache");
      expect(res.count).toBe(1);
      expect(res.results[0].evidence?.[0]).toMatchObject({
        file: "cache.md",
        start_line: 1,
        end_line: 3,
      });

      const explicit = await mgr.ensureEvidence("w", null);
      expect(explicit).toMatchObject({ backfilled: false, reason: "already-present" });

      // sync clears chunk evidence; the next search must lazily re-backfill it.
      mgr.sync("w");
      const afterSync = await mgr.search("w", "cache");
      expect(afterSync.results[0]?.evidence?.length).toBeGreaterThan(0);
    } finally {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("search degradation", () => {
  it("still returns BM25 results when graph loading throws", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-badgraph-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-data-"));
    const concepts = join(root, "wiki", "concepts");
    mkdirSync(concepts, { recursive: true });
    writeFileSync(
      join(concepts, "cache.md"),
      buildPage({ type: "concept", title: "Cache" }, "Redis cache stores hot data."),
    );

    const mgr = createWikiSourceManager(dataDir);
    try {
      mgr.register({ name: "w", path: root });
      withWriteDb(root, (db) => {
        db.exec("DROP TABLE graph_edge");
        db.exec("DROP TABLE entity_edge");
      });
      evictWikiDb("w");

      const res = await mgr.search("w", "redis cache");
      expect(res.count).toBe(1);
      expect(res.results[0].title).toBe("Cache");
    } finally {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("degrades to the same BM25 results on embedding 500/bad JSON/timeout/dimension mismatch", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-embfail-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-data-"));
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, "cache.md"), "## Cache\n\nA cache stores hot data for fast reads.");
    writeFileSync(
      join(concepts, "cache.md"),
      buildPage({ type: "concept", title: "Cache", sources: ["cache.md"] }, "Cache stores hot data."),
    );

    type Mode = "ok" | "500" | "badjson" | "wrongdim" | "timeout";
    let mode: Mode = "ok";
    const server: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (mode === "timeout") {
          setTimeout(() => res.end("{}"), 200);
          return;
        }
        if (mode === "500") {
          res.statusCode = 500;
          res.end("upstream down");
          return;
        }
        if (mode === "badjson") {
          res.end("this is not json");
          return;
        }
        const json = JSON.parse(body || "{}") as { input?: string | string[] };
        const inputs = Array.isArray(json.input) ? json.input : [json.input ?? ""];
        const vec = mode === "wrongdim" ? [1, 0] : [1, 0, 0];
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ data: inputs.map((_t, index) => ({ index, embedding: vec })) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const embedding = { baseUrl: `http://127.0.0.1:${port}/v1`, model: "mock-fail", timeoutMs: 20 };

    const mgr = createWikiSourceManager(dataDir);
    try {
      mgr.register({ name: "w", path: root });
      await mgr.reindex("w", embedding);
      const baseline = await mgr.search("w", "cache hot data", 5, { embedding: null });
      expect(baseline.count).toBeGreaterThan(0);

      for (const m of ["500", "badjson", "wrongdim", "timeout"] as Mode[]) {
        mode = m;
        const failed = await mgr.search("w", "cache hot data", 5, { embedding });
        expect(failed.results.map((r) => r.path)).toEqual(baseline.results.map((r) => r.path));
        expect(failed.results.map((r) => r.score)).toEqual(baseline.results.map((r) => r.score));
      }
    } finally {
      mgr.remove("w");
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("failed extraction preserves evidence", () => {
  it("keeps old page_chunk / entity_edge when a source re-extraction fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-fail-preserve-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-data-"));
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, "fail.md"), "# Source\n\nOld evidence text.");
    writeFileSync(
      join(concepts, "cache.md"),
      buildPage({ type: "concept", title: "Cache", sources: ["fail.md"] }, "Cache page."),
    );
    writeFileSync(
      join(concepts, "other.md"),
      buildPage({ type: "concept", title: "Other" }, "Other page."),
    );

    const mgr = createWikiSourceManager(dataDir);
    try {
      mgr.register({ name: "w", path: root });
      withWriteDb(root, (db) => {
        writePageChunks(db, [
          {
            page_id: "concepts/cache",
            source_file: "fail.md",
            chunk_index: 0,
            start_line: 1,
            end_line: 3,
            text: "Old evidence text.",
            sha: "old-sha",
          },
        ]);
        writeEntityEdges(db, [
          {
            source_id: "concepts/cache",
            target_id: "concepts/other",
            label: "related",
            kind: "related",
            source_file: "fail.md",
            source_chunk: "fail.md#0",
            weight: 1,
          },
        ]);
      });
      evictWikiDb("w");

      // No LLM credentials → extraction fails; ingest rejects after writing index.
      await expect(mgr.ingest("w", {})).rejects.toThrow(/failed to ingest|apiKey/);

      const preserved = withWriteDb(root, (db) => ({
        chunks: readPageChunks(db),
        edges: readEntityEdges(db),
      }));
      expect(preserved.chunks.map((c) => c.source_file)).toContain("fail.md");
      expect(preserved.edges).toHaveLength(1);
      expect(preserved.edges[0]).toMatchObject({ source_file: "fail.md", label: "related" });
    } finally {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});


describe("allMergeFailed preserves previous evidence", () => {
  it("does not invalidate or rewrite chunks when every merge fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-merge-fail-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-data-"));
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, "cache.md"), "## Cache\n\nNew source v2.");
    writeFileSync(
      join(concepts, "cache.md"),
      buildPage({ type: "concept", title: "Cache", sources: ["cache.md"] }, "Old cache body about eviction."),
    );
    writeFileSync(
      join(concepts, "other.md"),
      buildPage({ type: "concept", title: "Other" }, "Other page."),
    );

    const mgr = createWikiSourceManager(dataDir);
    try {
      mgr.register({ name: "w", path: root });
      withWriteDb(root, (db) => {
        writePageChunks(db, [
          {
            page_id: "concepts/cache",
            source_file: "cache.md",
            chunk_index: 0,
            start_line: 1,
            end_line: 1,
            text: "Old evidence.",
            sha: "old-sha",
          },
        ]);
        writeEntityEdges(db, [
          {
            source_id: "concepts/cache",
            target_id: "concepts/other",
            label: "related",
            kind: "related",
            source_file: "cache.md",
            source_chunk: "cache.md#0",
            weight: 1,
          },
        ]);
      });
      evictWikiDb("w");

      const fakeLlm = {
        config: {
          protocol: "openai",
          baseUrl: "http://unused",
          apiKey: "x",
          model: "fake",
          maxTokens: 1000,
          timeoutMs: 1000,
          stream: false,
        },
        async chat(params: { label?: string }) {
          const label = params.label ?? "";
          if (label.startsWith("analysis:")) return "Analysis: Cache entity.";
          if (label.startsWith("generate:")) {
            return [
              '<<<FILE path="wiki/concepts/cache.md">>>',
              "---",
              "type: concept",
              "title: Cache",
              "sources: [cache.md]",
              "---",
              "",
              "New candidate body about cache.",
              "<<<END>>>",
            ].join("\n");
          }
          if (label.startsWith("merge-")) throw new Error("merge failure");
          return "";
        },
      } as never;

      await expect(mgr.ingest("w", {}, { llm: fakeLlm })).rejects.toThrow(/failed to ingest/);

      const preserved = withWriteDb(root, (db) => ({
        chunks: readPageChunks(db),
        edges: readEntityEdges(db),
      }));
      expect(preserved.chunks.map((c) => c.source_file)).toContain("cache.md");
      expect(preserved.edges).toHaveLength(1);
      expect(preserved.edges[0]).toMatchObject({ source_file: "cache.md", target_id: "concepts/other" });
    } finally {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});


describe("reindex chunk dedupe", () => {
  it("keeps one source chunk and links multiple pages without copying", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-chunk-dedupe-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-data-"));
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, "shared.md"), "## Shared\n\nOne shared source chunk body.");
    writeFileSync(
      join(concepts, "a.md"),
      buildPage({ type: "concept", title: "A", sources: ["shared.md"] }, "Page A summary."),
    );
    writeFileSync(
      join(concepts, "b.md"),
      buildPage({ type: "concept", title: "B", sources: ["shared.md"] }, "Page B summary."),
    );

    const mgr = createWikiSourceManager(dataDir);
    try {
      mgr.register({ name: "w", path: root });
      await mgr.reindex("w", null);
      const counts = withWriteDb(root, (db) => ({
        chunks: (db.prepare("SELECT COUNT(*) n FROM source_chunk").get() as { n: number }).n,
        links: (db.prepare("SELECT COUNT(*) n FROM page_chunk_link").get() as { n: number }).n,
        dupSources: (db.prepare("SELECT COUNT(*) n FROM (SELECT source_file, chunk_index FROM source_chunk GROUP BY source_file, chunk_index HAVING COUNT(*) > 1)").get() as { n: number }).n,
      }));
      expect(counts).toEqual({ chunks: 1, links: 2, dupSources: 0 });
    } finally {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
