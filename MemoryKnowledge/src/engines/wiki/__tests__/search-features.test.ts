import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWikiSourceManager } from "../manager.js";
import { buildPage } from "../ingest-v2/frontmatter.js";
import { getReadDb, readEntityEdges } from "../index-db.js";
import type { LlmConfig } from "../../../config.js";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "wiki-feat-"));
  const dataDir = mkdtempSync(join(tmpdir(), "wiki-data-"));
  const concepts = join(root, "wiki", "concepts");
  const sources = join(root, "raw", "sources");
  mkdirSync(concepts, { recursive: true });
  mkdirSync(sources, { recursive: true });
  const spec = ["## Shared Widget", "", "Alpha uses SharedWidget. Beta also uses SharedWidget."].join("\n");
  writeFileSync(join(sources, "spec.md"), spec);
  writeFileSync(
    join(concepts, "alpha.md"),
    buildPage({ type: "concept", title: "Alpha", sources: ["spec.md"] }, "Alpha uses SharedWidget for routing."),
  );
  writeFileSync(
    join(concepts, "beta.md"),
    buildPage({ type: "concept", title: "Beta", sources: ["spec.md"] }, "Beta also uses SharedWidget for rendering."),
  );
  writeFileSync(
    join(concepts, "gamma.md"),
    buildPage({ type: "concept", title: "Gamma", sources: ["spec.md"] }, "Gamma is an unrelated cache page."),
  );
  const mgr = createWikiSourceManager(dataDir);
  mgr.register({ name: "w", path: root });
  return { root, dataDir, mgr, spec };
}

const llm: LlmConfig = {
  mode: "custom",
  protocol: "openai",
  provider: "custom",
  apiKey: "k",
  model: "chat",
  baseUrl: "https://chat.example/v1",
  maxTokens: 100,
  timeoutMs: 1000,
};

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe("search feature integration", () => {
  it("falls back to the original ordering and query when rerank/rewrite fail", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    const baseline = await mgr.search("w", "Alpha SharedWidget", 10, { embedding: null });
    expect(baseline.results.length).toBeGreaterThan(1);

    const rewrite = { client: { chat: vi.fn(async () => { throw new Error("timeout"); }) } };
    const rerank = {
      baseUrl: "https://rerank.example/v1",
      model: "m",
      fetchImpl: vi.fn(async () => { throw new Error("timeout"); }) as never,
    };
    const degraded = await mgr.search("w", "Alpha SharedWidget", 10, {
      embedding: null,
      rewrite,
      rerank,
      debugTimings: true,
    });
    expect(degraded.results.map((r) => r.path)).toEqual(baseline.results.map((r) => r.path));
    expect(degraded.results.map((r) => r.score)).toEqual(baseline.results.map((r) => r.score));
    expect(degraded.timings?.rerankMs).toBeGreaterThanOrEqual(0);
    expect(degraded.timings?.rewriteMs).toBeGreaterThanOrEqual(0);
  });

  it("reorders fused seeds with a successful reranker", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    const baseline = await mgr.search("w", "Alpha SharedWidget", 10, { embedding: null });
    expect(baseline.results.length).toBeGreaterThan(1);
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { documents: string[] };
      const n = body.documents.length;
      const results = body.documents.map((_, index) => ({ index, relevance_score: index })).reverse();
      return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const res = await mgr.search("w", "Alpha SharedWidget", 10, {
      embedding: null,
      rerank: { baseUrl: "https://rerank.example/v1", model: "m", topN: n0(10), fetchImpl: fetchImpl as never },
      debugTimings: true,
    });
    expect(fetchImpl).toHaveBeenCalled();
    expect(res.results[0].path).not.toBe(baseline.results[0].path);
    expect(res.timings?.rerankMs).toBeGreaterThanOrEqual(0);
  });

  it("backfills synthetic entity edges idempotently and uses entity PPR for two-hop recall", async () => {
    const { root, dataDir, mgr, spec } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    const chat = vi.fn(async () =>
      '```json\n{"entities":[{"name":"SharedWidget","type":"component","aliases":["SW"]}],"relations":[{"source":"Alpha","target":"SharedWidget","label":"uses","kind":"uses"}]}\n```',
    );
    const first = await mgr.backfillEntityGraph("w", llm, { llm: { chat } as never });
    expect(first.totalSources).toBe(1);
    expect(first.edgesWritten).toBeGreaterThan(0);
    expect(first.failedSources).toEqual([]);
    const db = getReadDb("w", root);
    const edges = readEntityEdges(db);
    expect(edges.some((e) => e.source_id.startsWith("entity:") || e.target_id.startsWith("entity:"))).toBe(true);

    // Re-running is idempotent: sources already having entity edges are skipped.
    const second = await mgr.backfillEntityGraph("w", llm, { llm: { chat } as never });
    expect(second.skippedSources).toBe(1);
    expect(second.edgesWritten).toBe(0);
    expect(chat).toHaveBeenCalledTimes(1);

    // Raw and pages untouched.
    expect(readFileSync(join(root, "raw", "sources", "spec.md"), "utf8")).toBe(spec);

    // Reindex keeps synthetic entity edges (prune must not drop entity: endpoints).
    await mgr.reindex("w");
    expect(readEntityEdges(getReadDb("w", root)).some((e) => e.target_id.startsWith("entity:"))).toBe(true);

    // Public graph view stays clean: no synthetic entity nodes/edges.
    const g = mgr.graph("w");
    expect(g.nodes.some((n) => n.id.startsWith("entity:"))).toBe(false);
    expect(g.edges.some((e) => e.source.startsWith("entity:") || e.target.startsWith("entity:"))).toBe(false);

    // Default graph mode is unchanged: no entity-PPR traversal unless explicitly requested.
    const legacy = await mgr.search("w", "Alpha", 10, {
      hop: 2,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
    });
    expect(legacy.results.some((r) => r.path === "wiki/concepts/beta.md")).toBe(false);

    // Entity PPR reaches Beta from Alpha via SharedWidget without any wikilink.
    const res = await mgr.search("w", "Alpha", 10, {
      hop: 2,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
      graphMode: "entity-ppr",
    });
    expect(res.results[0].path).toBe("wiki/concepts/alpha.md");
    const beta = res.results.find((r) => r.path === "wiki/concepts/beta.md");
    expect(beta).toBeDefined();
    expect(beta!.hop).toBe(2);
    expect(beta!.score).toBeGreaterThan(0);
  });
});

function n0(n: number): number {
  return n;
}
