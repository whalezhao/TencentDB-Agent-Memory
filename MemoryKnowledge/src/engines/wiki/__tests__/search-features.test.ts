import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWikiSourceManager } from "../manager.js";
import { buildPage } from "../ingest-v2/frontmatter.js";
import { getReadDb, readEntityEdges, withWriteDb, writeChunkVectors, writeEntityEdges } from "../index-db.js";
import { entityVectorsPath, readEntityVectors } from "../entity-vectors.js";
import type { EmbeddingConfig } from "../embedding.js";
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
    const baseline = await mgr.search("w", "Alpha SharedWidget", 10, { embedding: null, rewrite: null });
    expect(baseline.results.length).toBeGreaterThan(1);

    const rewrite = {
      client: { chat: vi.fn(async () => { throw new Error("timeout"); }) },
      keywordsSource: "llm" as const,
    };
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

    // Default-on listwise rerank / rewrite with no LLM credentials must fall
    // back to baseline rather than throwing or blocking search.
    const noCredentials: LlmConfig = {
      ...llm,
      baseUrl: "",
      apiKey: "",
      rerankEnabled: true,
      rerankMode: "listwise",
      rerankFusion: "full",
      rewriteEnabled: true,
      rewriteMode: "keywords",
      rewriteKeywordsSource: "deterministic",
      rewriteKeywordFusion: true,
      rewriteKeywordGateScore: 11,
      rewriteBaseWeight: 2,
      rewriteKeywordWeight: 1,
      rewriteProtectTop1: true,
      hybridKeywordsFusion: true,
      hybridKeywordsWeight: 0.5,
    };
    const missingConfig = await mgr.search("w", "Alpha SharedWidget", 10, {
      embedding: null,
      llm: noCredentials,
    });
    expect(missingConfig.results.map((r) => r.path)).toEqual(
      baseline.results.map((r) => r.path),
    );
    expect(missingConfig.results.map((r) => r.score)).toEqual(
      baseline.results.map((r) => r.score),
    );
  });

  it("keeps the full FTS BM25 seed list when no seedLimit is given (baseline parity)", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-parity-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-parity-data-"));
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, "corpus.md"), "# Corpus\n\nParity seed material.\n");
    for (let i = 1; i <= 45; i++) {
      writeFileSync(
        join(concepts, `p${String(i).padStart(2, "0")}.md`),
        buildPage(
          { type: "concept", title: `Parity Page ${i}`, sources: ["corpus.md"] },
          `hitword content for parity page number ${i}.`,
        ),
      );
    }
    const mgr = createWikiSourceManager(dataDir);
    mgr.register({ name: "w", path: root });
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    let captured: string[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { documents: string[] };
      captured = body.documents;
      const results = body.documents.map((_, index) => ({ index, relevance_score: index }));
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    await mgr.search("w", "hitword", 10, {
      embedding: null,
      rerank: {
        baseUrl: "https://rerank.example/v1",
        model: "parity-model",
        topN: 60,
        fetchImpl: fetchImpl as never,
      },
    });
    // ftsSearch returns up to max(2*limit, 80) rows and baseline keeps all of
    // them; the old BM25-only slice(0, seedPoolSize) truncated to 40 here.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(captured.length).toBe(45);
    expect(captured.some((doc) => doc.includes("Parity Page 45"))).toBe(true);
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
    let seenDocuments: string[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { documents: string[] };
      seenDocuments = body.documents;
      const results = body.documents.map((_, index) => ({ index, relevance_score: index })).reverse();
      return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const res = await mgr.search("w", "Alpha SharedWidget", 10, {
      embedding: null,
      rerank: { baseUrl: "https://rerank.example/v1", model: "m", topN: n0(10), fetchImpl: fetchImpl as never },
      debugTimings: true,
    });
    expect(fetchImpl).toHaveBeenCalled();
    // Rerank input carries relevant evidence chunk text, not only title+snippet.
    expect(seenDocuments.some((doc) => doc.includes("Alpha uses SharedWidget"))).toBe(true);
    expect(seenDocuments.every((doc) => doc.length <= 1400)).toBe(true);
    expect(res.results[0].path).not.toBe(baseline.results[0].path);
    expect(res.timings?.rerankMs).toBeGreaterThanOrEqual(0);
  });

  it("hybrid-safe rerank freezes baseline top5 on high confidence and uses full order on low confidence", async () => {
    const { root, dataDir, mgr } = setup();
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const json = JSON.parse(body) as { input: string[] };
        const data = json.input.map((text, index) => ({
          index,
          embedding: [1, text.toLowerCase().includes("alpha") ? 1 : 0.5],
        }));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const embedding: EmbeddingConfig = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "mock-embed",
      dimensions: 2,
    };
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      void new Promise<void>((resolve) => server.close(() => resolve()));
    };
    for (const [name, body] of [
      ["delta", "Delta uses SharedWidget for Alpha routing."],
      ["epsilon", "Epsilon uses SharedWidget for Alpha caching."],
      ["zeta", "Zeta uses SharedWidget for Alpha logging with many extra words."],
    ]) {
      writeFileSync(
        join(root, "wiki", "concepts", `${name}.md`),
        buildPage({ type: "concept", title: name, sources: ["spec.md"] }, body),
      );
    }
    await mgr.reindex("w", embedding);
    const baseline = await mgr.search("w", "Alpha SharedWidget", 3, {
      embedding,
      hop: 0,
    });
    expect(baseline.results.length).toBe(3);
    const baselineSet = baseline.results.map((r) => r.path).sort();

    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { documents: string[] };
      const results = body.documents
        .map((_, index) => ({ index, relevance_score: index }))
        .reverse();
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const rerank = {
      baseUrl: "https://rerank.example/v1",
      model: "m",
      topN: 6,
      hybridGateScore: 0,
      fetchImpl: fetchImpl as never,
    };
    const safe = await mgr.search("w", "Alpha SharedWidget", 3, {
      embedding,
      hop: 0,
      rerank,
    });
    // High-confidence baseline: frozen top5 set, only reordered by rerank.
    expect(safe.results.map((r) => r.path).sort()).toEqual(baselineSet);
    expect(safe.results[0].path).not.toBe(baseline.results[0].path);

    // Low-confidence baseline: complete reranked order (gate not met).
    const low = await mgr.search("w", "Alpha SharedWidget", 3, {
      embedding,
      hop: 0,
      rerank: { ...rerank, hybridGateScore: 1e9 },
    });
    expect(low.results[0].path).not.toBe(safe.results[0].path);
    expect(low.results.map((r) => r.path).sort()).not.toEqual(baselineSet);

    // Explicit opt-out disables the safe freeze.
    const off = await mgr.search("w", "Alpha SharedWidget", 3, {
      embedding,
      hop: 0,
      rerank: { ...rerank, hybridSafe: false },
    });
    expect(off.results.map((r) => r.path)).toEqual(low.results.map((r) => r.path));
  });

  it("supports LLM listwise rerank over rich documents while preserving the score scale", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    const baseline = await mgr.search("w", "Alpha SharedWidget", 10, { embedding: null });
    expect(baseline.results.length).toBeGreaterThan(1);
    let seenPrompt = "";
    const chat = vi.fn(async (params: { prompt: string }) => {
      seenPrompt = params.prompt;
      const count = (params.prompt.match(/^\[\d+\]/gm) ?? []).length;
      return JSON.stringify(Array.from({ length: count }, (_, i) => count - 1 - i));
    });
    const res = await mgr.search("w", "Alpha SharedWidget", 10, {
      embedding: null,
      rerank: {
        mode: "listwise",
        baseUrl: "https://chat.example/v1",
        model: "listwise-model",
        topN: 10,
        fusionMode: "full",
        client: { chat },
      },
      debugTimings: true,
    });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(seenPrompt).toContain("Alpha uses SharedWidget");
    expect(res.results[0].path).not.toBe(baseline.results[0].path);
    expect(res.results.map((r) => r.score).sort((a, b) => b - a)).toEqual(
      baseline.results.map((r) => r.score).sort((a, b) => b - a),
    );
    expect(res.timings?.rerankMs).toBeGreaterThanOrEqual(0);
  });

  it("query-gated keyword fusion protects baseline top1; fallback keeps tail replace", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-keywords-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-keywords-data-"));
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, "corpus.md"), "Needle corpus with uniqueexpansionterm.");
    for (let i = 1; i <= 5; i++) {
      writeFileSync(
        join(concepts, `hit${i}.md`),
        buildPage(
          { type: "concept", title: `Needle Hit ${i}`, sources: ["corpus.md"] },
          `needle needle needle hit page ${i}.`,
        ),
      );
    }
    writeFileSync(
      join(concepts, "target.md"),
      buildPage(
        { type: "concept", title: "Extended Target", sources: ["corpus.md"] },
        "A much longer target body with needle once and uniqueexpansionterm buried near the end so it ranks below the top five.",
      ),
    );
    const mgr = createWikiSourceManager(dataDir);
    mgr.register({ name: "w", path: root });
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");

    const baseline = await mgr.search("w", "needle", 5, { embedding: null, rewrite: null });
    expect(baseline.results.map((r) => r.path)).not.toContain("wiki/concepts/target.md");
    expect(baseline.results.length).toBe(5);

    const chat = vi.fn(async () => '["uniqueexpansionterm"]');
    const safe = await mgr.search("w", "needle", 5, {
      embedding: null,
      rewrite: { client: { chat }, keywordsSource: "llm" },
      debugTimings: true,
    });
    expect(chat).toHaveBeenCalledTimes(1);
    const safePaths = safe.results.map((r) => r.path);
    // Baseline top1 is protected at index 0 even though keyword RRF would
    // otherwise promote the target above it.
    expect(safePaths[0]).toBe(baseline.results[0].path);
    expect(safePaths).toContain("wiki/concepts/target.md");
    expect(safePaths.length).toBe(5);
    expect(safe.timings?.rewriteMs).toBeGreaterThanOrEqual(0);

    // Disabling top1 protection lets the keyword-promoted target take rank 0.
    const noProtect = await mgr.search("w", "needle", 5, {
      embedding: null,
      rewrite: { client: { chat }, keywordsSource: "llm" },
      rewriteProtectTop1: false,
    });
    expect(noProtect.results[0].path).toBe("wiki/concepts/target.md");

    // A heavy original weight keeps the baseline order/top5 even without protection.
    const heavyBase = await mgr.search("w", "needle", 5, {
      embedding: null,
      rewrite: { client: { chat }, keywordsSource: "llm" },
      rewriteProtectTop1: false,
      rewriteBaseWeight: 1000,
    });
    expect(heavyBase.results.map((r) => r.path)).toEqual(baseline.results.map((r) => r.path));

    // Zero keyword weight removes keyword influence, leaving baseline order.
    const zeroKeyword = await mgr.search("w", "needle", 5, {
      embedding: null,
      rewrite: { client: { chat }, keywordsSource: "llm" },
      rewriteKeywordWeight: 0,
    });
    expect(zeroKeyword.results.map((r) => r.path)).toEqual(baseline.results.map((r) => r.path));

    // Gate disabled via threshold and tail replace explicitly enabled: tail replacement only.
    const tailOnly = await mgr.search("w", "needle", 5, {
      embedding: null,
      rewrite: { client: { chat }, keywordsSource: "llm" },
      rewriteKeywordGateScore: 0,
      rewriteKeywordTailReplace: true,
    });
    const tailPaths = tailOnly.results.map((r) => r.path);
    expect(tailPaths.slice(0, 4)).toEqual(
      baseline.results.slice(0, 4).map((r) => r.path),
    );
    expect(tailPaths[4]).toBe("wiki/concepts/target.md");

    // Gate disabled via env flag: tail replacement and append leave top5 unchanged
    // when tail replacement is also off.
    const noTail = await mgr.search("w", "needle", 5, {
      embedding: null,
      rewrite: { client: { chat }, keywordsSource: "llm" },
      rewriteKeywordFusion: false,
      rewriteKeywordTailReplace: false,
    });
    expect(noTail.results.map((r) => r.path)).toEqual(baseline.results.map((r) => r.path));
    expect(noTail.results.map((r) => r.score)).toEqual(baseline.results.map((r) => r.score));

    // Keyword top1 already in baseline top5 is skipped by the tail fallback;
    // top5 stays unchanged.
    const skipBaseline = await mgr.search("w", "needle hit", 5, { embedding: null });
    const skipChat = vi.fn(async () => '["hit"]');
    const skipped = await mgr.search("w", "needle hit", 5, {
      embedding: null,
      rewrite: { client: { chat: skipChat }, keywordsSource: "llm" },
      rewriteKeywordGateScore: 0,
    });
    expect(skipChat).toHaveBeenCalledTimes(1);
    expect(skipped.results.map((r) => r.path)).toEqual(
      skipBaseline.results.map((r) => r.path),
    );

    const weighted = await mgr.search("w", "needle", 5, {
      embedding: null,
      rewrite: { client: { chat }, keywordsSource: "llm" },
      rewriteWeightedFusion: true,
    });
    const weightedPaths = weighted.results.map((r) => r.path);
    expect(weightedPaths).toContain("wiki/concepts/target.md");
    expect(weightedPaths.length).toBe(5);
  });

  it("empty or no-hit keyword expansions keep the original order and scores", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    const baseline = await mgr.search("w", "Alpha SharedWidget", 10, { embedding: null, rewrite: null });
    const empty = await mgr.search("w", "Alpha SharedWidget", 10, {
      embedding: null,
      rewrite: { client: { chat: vi.fn(async () => '["   ", ""]') }, keywordsSource: "llm" },
    });
    expect(empty.results.map((r) => r.path)).toEqual(baseline.results.map((r) => r.path));
    expect(empty.results.map((r) => r.score)).toEqual(baseline.results.map((r) => r.score));
    const noHits = await mgr.search("w", "Alpha SharedWidget", 10, {
      embedding: null,
      rewrite: { client: { chat: vi.fn(async () => '["zzzznotfoundterm"]') }, keywordsSource: "llm" },
    });
    expect(noHits.results.map((r) => r.path)).toEqual(baseline.results.map((r) => r.path));
    expect(noHits.results.map((r) => r.score)).toEqual(baseline.results.map((r) => r.score));
  });

  it("multiquery expansion recalls pages the original BM25 query misses", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    expect((await mgr.search("w", "opaquequestion", 10, { embedding: null })).results).toEqual([]);
    const rewrite = {
      mode: "multiquery" as const,
      client: { chat: vi.fn(async () => '["Gamma cache"]') },
    };
    const res = await mgr.search("w", "opaquequestion", 10, {
      embedding: null,
      rewrite,
      debugTimings: true,
    });
    expect(res.results.some((r) => r.path === "wiki/concepts/gamma.md")).toBe(true);
    expect(res.timings?.rewriteMs).toBeGreaterThanOrEqual(0);
  });

  it("HyDE passage vector recall finds pages with zero lexical overlap", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-hyde-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-hyde-data-"));
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const json = JSON.parse(body) as { input: string[] };
        const data = json.input.map((text, index) => {
          const lower = text.toLowerCase();
          const match = lower.includes("golden");
          return { index, embedding: match ? [1, 0, 0] : [0, 1, 0] };
        });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const embedding: EmbeddingConfig = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "hyde-embed",
      dimensions: 3,
    };
    const mgr = createWikiSourceManager(dataDir);
    cleanup = () => {
      mgr.remove("g");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      void new Promise<void>((resolve) => server.close(() => resolve()));
    };
    mkdirSync(join(root, "wiki", "concepts"), { recursive: true });
    mkdirSync(join(root, "raw", "sources"), { recursive: true });
    writeFileSync(join(root, "raw", "sources", "golden.md"), "Gamma contains the golden token.");
    writeFileSync(
      join(root, "wiki", "concepts", "gamma.md"),
      buildPage(
        { type: "concept", title: "Gamma", sources: ["golden.md"] },
        "Gamma contains the golden token.",
      ),
    );
    mgr.register({ name: "g", path: root });
    await mgr.reindex("g", embedding);

    const rewrite = {
      mode: "hyde" as const,
      client: {
        chat: vi.fn(async () =>
          "A hypothetical passage describing the golden token found in the Gamma concept page.",
        ),
      },
    };
    const res = await mgr.search("g", "opaque question", 10, {
      embedding,
      rewrite,
      hop: 0,
      debugTimings: true,
    });
    expect(res.results.some((r) => r.path === "wiki/concepts/gamma.md")).toBe(true);
    expect(res.timings?.rewriteMs).toBeGreaterThanOrEqual(0);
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

    // Explicit legacy ppr stays unchanged: no entity-PPR traversal.
    const legacy = await mgr.search("w", "Alpha", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
      graphMode: "ppr",
    });
    expect(legacy.results.some((r) => r.path === "wiki/concepts/beta.md")).toBe(false);

    // Entity PPR reaches Beta from Alpha via SharedWidget without any wikilink.
    const res = await mgr.search("w", "Alpha", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
      graphMode: "entity-ppr",
    });
    expect(res.results[0].path).toBe("wiki/concepts/beta.md");
    expect(res.results.some((r) => r.path === "wiki/concepts/alpha.md")).toBe(true);
    const beta = res.results.find((r) => r.path === "wiki/concepts/beta.md");
    expect(beta).toBeDefined();
    expect(beta!.hop).toBe(2);
    expect(beta!.score).toBeGreaterThan(0);

    // hop>0 without graphMode defaults to entity-ppr.
    const defaultRes = await mgr.search("w", "Alpha", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
    });
    expect(defaultRes.results.map((r) => r.path)).toEqual(res.results.map((r) => r.path));
    expect(defaultRes.results.map((r) => r.score)).toEqual(res.results.map((r) => r.score));

    // hop=0 never reaches graph expansion, regardless of graphMode.
    const hop0 = await mgr.search("w", "Alpha", 10, {
      hop: 0,
      embedding: null,
    });
    const hop0Entity = await mgr.search("w", "Alpha", 10, {
      hop: 0,
      embedding: null,
      graphMode: "entity-ppr",
    });
    expect(hop0.results.map((r) => ({ path: r.path, score: r.score }))).toEqual(
      hop0Entity.results.map((r) => ({ path: r.path, score: r.score })),
    );

    // With seedDecay=1 the page-PPR baseline is preserved verbatim as the
    // prefix; extras only fill unused slots.
    const parityRes = await mgr.search("w", "Alpha", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
      graphMode: "entity-ppr",
      entityPprSeedDecay: 1,
    });
    const ppr = await mgr.search("w", "Alpha", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
      graphMode: "ppr",
    });
    expect(ppr.results.length).toBeLessThan(10);
    expect(parityRes.results.slice(0, ppr.results.length).map((r) => r.path)).toEqual(
      ppr.results.map((r) => r.path),
    );
    expect(parityRes.results.slice(0, ppr.results.length).map((r) => r.score)).toEqual(
      ppr.results.map((r) => r.score),
    );
  });

  it("force backfill never prunes source_chunk, page_chunk_link or chunk_vec", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    withWriteDb(root, (db) => {
      writeChunkVectors(db, [{ source_file: "spec.md", chunk_index: 0, dim: 1, vec: Buffer.alloc(4) }]);
    });
    const counts = () => {
      const db = getReadDb("w", root);
      const n = (table: string) =>
        (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      return { chunks: n("source_chunk"), links: n("page_chunk_link"), vectors: n("chunk_vec") };
    };
    const before = counts();
    expect(before.chunks).toBeGreaterThan(0);
    expect(before.links).toBeGreaterThan(0);
    expect(before.vectors).toBeGreaterThan(0);

    const chat = vi.fn(async () =>
      '```json\n{"entities":[{"name":"SharedWidget","type":"component"}],"relations":[]}\n```',
    );
    await mgr.backfillEntityGraph("w", llm, { llm: { chat } as never, force: true });
    expect(counts()).toEqual(before);
    expect(
      readEntityEdges(getReadDb("w", root)).some((e) => e.target_id.startsWith("entity:")),
    ).toBe(true);
  });

  it("keeps synthetic entity edges after modifying a source and re-ingesting", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    const analysis =
      '```json\n{"entities":[{"name":"SharedWidget","type":"component","aliases":["SW"]}],"relations":[{"source":"Alpha","target":"SharedWidget","label":"uses","kind":"uses"}]}\n```';
    await mgr.backfillEntityGraph("w", llm, {
      llm: { chat: vi.fn(async () => analysis) } as never,
    });

    writeFileSync(join(root, "raw", "sources", "spec.md"), `${analysis}\nUpdated source text.\n`);
    const fakeLlm = {
      chat: vi.fn(async (params: { label?: string }) => {
        if (params.label?.startsWith("analysis:")) {
          return '```json\n{"entities":[{"name":"SharedWidget","type":"component","aliases":["SW"]}],"relations":[{"source":"Alpha","target":"SharedWidget","label":"uses","kind":"uses"}]}\n```';
        }
        if (params.label?.startsWith("generate:")) {
          return [
            '<<<FILE path="wiki/concepts/delta.md">>>',
            "---",
            "type: concept",
            "title: Delta",
            "sources: [spec.md]",
            "---",
            "",
            "Delta also uses SharedWidget.",
            "<<<END>>>",
          ].join("\n");
        }
        return "";
      }),
    } as never;

    await mgr.ingest("w", llm, { llm: fakeLlm, embedding: null });
    const edges = readEntityEdges(getReadDb("w", root));
    expect(edges.some((e) => e.target_id.startsWith("entity:"))).toBe(true);

    const res = await mgr.search("w", "Alpha", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
      graphMode: "entity-ppr",
    });
    expect(res.results.find((r) => r.path === "wiki/concepts/beta.md")).toBeDefined();
  });

  it("shares an operation lock between ingest and backfill and clamps backfill timeout", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    let releaseChat!: (v: string) => void;
    const pending = new Promise<string>((resolve) => {
      releaseChat = resolve;
    });
    const backfillPromise = mgr.backfillEntityGraph("w", llm, {
      llm: { chat: vi.fn(() => pending) } as never,
      timeoutMs: 9_999_999,
    });
    await vi.waitFor(() => expect(mgr.isOperationBusy("w")).toBe(true));
    const busy = await mgr.ingest("w", llm, { llm: { chat: vi.fn(async () => "") } as never }).catch((e) => e);
    expect(busy?.name).toBe("WikiOperationBusyError");
    const secondBackfill = await mgr
      .backfillEntityGraph("w", llm, { llm: { chat: vi.fn(async () => "") } as never })
      .catch((e) => e);
    expect(secondBackfill?.name).toBe("WikiOperationBusyError");
    releaseChat('```json\n{"entities":[],"relations":[]}\n```');
    await backfillPromise;
    expect(mgr.isOperationBusy("w")).toBe(false);
  });

  it("backfill → modify one source → ingest keeps a single mention row", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-mention-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-mention-data-"));
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, "a.md"), "## Alpha\nAlpha uses SharedWidget.");
    writeFileSync(join(sources, "b.md"), "## Beta\nBeta uses SharedWidget.");
    writeFileSync(
      join(concepts, "alpha.md"),
      buildPage({ type: "concept", title: "Alpha", sources: ["a.md"] }, "Alpha uses SharedWidget."),
    );
    writeFileSync(
      join(concepts, "beta.md"),
      buildPage({ type: "concept", title: "Beta", sources: ["b.md"] }, "Beta uses SharedWidget."),
    );
    const mgr = createWikiSourceManager(dataDir);
    mgr.register({ name: "w", path: root });
    await mgr.reindex("w");

    // Prime source states for both sources with an initial ingest.
    const primeLlm = {
      chat: vi.fn(async (params: { prompt?: string; label?: string }) => {
        if (params.label?.startsWith("analysis:")) {
          return '```json\n{"entities":[{"name":"SharedWidget","type":"component"}],"relations":[]}\n```';
        }
        const prompt = params.prompt ?? "";
        const path = prompt.includes("b.md") ? "wiki/concepts/gen-b.md" : "wiki/concepts/gen-a.md";
        return [
          `<<<FILE path="${path}">>>`,
          "---",
          "type: concept",
          "title: Generated",
          "sources: [a.md, b.md]",
          "---",
          "",
          "Generated page.",
          "<<<END>>>",
        ].join("\n");
      }),
    } as never;
    await mgr.ingest("w", llm, { llm: primeLlm, embedding: null });

    const analysis =
      '```json\n{"entities":[{"name":"SharedWidget","type":"component"}],"relations":[{"source":"Alpha","target":"SharedWidget","label":"uses","kind":"uses"}]}\n```';
    await mgr.backfillEntityGraph("w", llm, {
      llm: { chat: vi.fn(async () => analysis) } as never,
    });
    const mentionRows = () =>
      readEntityEdges(getReadDb("w", root)).filter(
        (e) => e.kind === "mention" && e.source_id === "concepts/beta",
      );
    expect(mentionRows().length).toBeGreaterThanOrEqual(1);
    expect(mentionRows().every((e) => e.source_file === "b.md")).toBe(true);

    // Modify only source a.md; source b.md stays unchanged and is skipped.
    writeFileSync(join(sources, "a.md"), `${analysis}\nAlpha updated uses SharedWidget.`);
    const ingestLlm = {
      chat: vi.fn(async (params: { label?: string }) => {
        if (params.label?.startsWith("analysis:")) {
          return '```json\n{"entities":[{"name":"SharedWidget","type":"component"}],"relations":[{"source":"Alpha","target":"SharedWidget","label":"uses","kind":"uses"}]}\n```';
        }
        if (params.label?.startsWith("generate:")) {
          return [
            '<<<FILE path="wiki/concepts/delta.md">>>',
            "---",
            "type: concept",
            "title: Delta",
            "sources: [a.md]",
            "---",
            "",
            "Delta uses SharedWidget.",
            "<<<END>>>",
          ].join("\n");
        }
        return "";
      }),
    } as never;
    await mgr.ingest("w", llm, { llm: ingestLlm, embedding: null });

    // The mention was re-attributed to source a.md without duplicating the pair.
    const rows = mentionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].source_file).toBe("a.md");
  });

  it("prunes deleted-source entity edges even when every pending backfill source fails", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    writeFileSync(join(root, "raw", "sources", "other.md"), "## Other\nOther uses SharedWidget.");
    await mgr.reindex("w");
    const analysis =
      '```json\n{"entities":[{"name":"SharedWidget","type":"component"}],"relations":[{"source":"Alpha","target":"SharedWidget","label":"uses","kind":"uses"}]}\n```';
    await mgr.backfillEntityGraph("w", llm, {
      llm: { chat: vi.fn(async () => analysis) } as never,
    });
    expect(readEntityEdges(getReadDb("w", root)).some((e) => e.source_file === "other.md")).toBe(true);

    unlinkSync(join(root, "raw", "sources", "other.md"));
    const result = await mgr.backfillEntityGraph("w", llm, {
      force: true,
      llm: { chat: vi.fn(async () => { throw new Error("llm down"); }) } as never,
    });
    expect(result.failedSources.length).toBeGreaterThan(0);
    expect(result.processedSources).toBe(0);
    const edges = readEntityEdges(getReadDb("w", root));
    expect(edges.some((e) => e.source_file === "other.md")).toBe(false);
    expect(edges.some((e) => e.source_file === "spec.md")).toBe(true);
  });

  it("backfill writes only synthetic entity edges and keeps explicit legacy retrieval byte-identical", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    const snapshot = async () => {
      const out: Record<string, unknown> = {};
      for (const graphMode of ["ppr", "ppr-pure", "bfs"] as const) {
        const res = await mgr.search("w", "Alpha", 10, {
          hop: 2,
          decay: 0.8,
          minScore: 0.01,
          seedLimit: 1,
          embedding: null,
          graphMode,
        });
        out[graphMode] = res.results.map((r) => ({ path: r.path, score: r.score, hop: r.hop }));
      }
      return out;
    };
    const before = await snapshot();
    const analysis =
      '```json\n{"entities":[{"name":"SharedWidget","type":"component"}],"relations":[{"source":"Alpha","target":"Beta","label":"related","kind":"related"}]}\n```';
    const backfilled = await mgr.backfillEntityGraph("w", llm, {
      llm: { chat: vi.fn(async () => analysis) } as never,
    });
    expect(backfilled.edgesWritten).toBeGreaterThan(0);
    const edges = readEntityEdges(getReadDb("w", root));
    expect(edges.length).toBeGreaterThan(0);
    expect(edges.every((e) => e.source_id.startsWith("entity:") || e.target_id.startsWith("entity:"))).toBe(true);
    expect(await snapshot()).toEqual(before);
  });

  it("backfill preserves pre-existing page→page typed edges", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    const seeded = {
      source_id: "concepts/alpha",
      target_id: "concepts/beta",
      label: "related",
      kind: "related",
      source_file: "spec.md",
      source_chunk: "spec.md#0",
      weight: 1,
    };
    withWriteDb(root, (db) => writeEntityEdges(db, [seeded]));
    const snapshot = async () =>
      (await mgr.search("w", "Alpha", 10, {
        hop: 2,
        decay: 0.8,
        minScore: 0.01,
        seedLimit: 1,
        embedding: null,
        graphMode: "ppr",
      })).results.map((r) => ({ path: r.path, score: r.score, hop: r.hop }));
    const before = await snapshot();
    const analysis =
      '```json\n{"entities":[{"name":"SharedWidget","type":"component"}],"relations":[{"source":"Alpha","target":"Beta","label":"related","kind":"related"}]}\n```';
    await mgr.backfillEntityGraph("w", llm, {
      force: true,
      llm: { chat: vi.fn(async () => analysis) } as never,
    });
    expect(
      readEntityEdges(getReadDb("w", root)).some(
        (e) =>
          e.source_id === seeded.source_id &&
          e.target_id === seeded.target_id &&
          e.kind === "related" &&
          e.source_chunk === seeded.source_chunk,
      ),
    ).toBe(true);
    expect(await snapshot()).toEqual(before);
  });

  it("generates entity-vector sidecar on backfill/reindex and ranks vector-seeded two-hop pages", async () => {
    const { root, dataDir, mgr } = setup();
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const json = JSON.parse(body) as { input: string[] };
        const data = json.input.map((text, index) => {
          const lower = text.toLowerCase();
          const vec = [
            lower.includes("widget") || lower.includes("shared") ? 1 : 0,
            lower.includes("alpha") ? 1 : 0,
            0.1,
          ];
          return { index, embedding: vec };
        });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const embedding: EmbeddingConfig = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "mock-embed",
      dimensions: 3,
    };
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      void new Promise<void>((resolve) => server.close(() => resolve()));
    };
    await mgr.reindex("w", embedding);
    expect(existsSync(entityVectorsPath(root))).toBe(true);

    const analysis =
      '```json\n{"entities":[{"name":"SharedWidget","type":"component"}],"relations":[{"source":"Alpha","target":"SharedWidget","label":"uses","kind":"uses"}]}\n```';
    const backfilled = await mgr.backfillEntityGraph("w", llm, {
      force: true,
      llm: { chat: vi.fn(async () => analysis) } as never,
      embedding,
    });
    expect(backfilled.edgesWritten).toBeGreaterThan(0);
    expect(backfilled.entityVectors).toMatchObject({ skipped: false, reason: "generated" });
    expect(backfilled.entityVectors.entries).toBeGreaterThan(0);
    const idempotent = await mgr.backfillEntityGraph("w", llm, {
      llm: { chat: vi.fn(async () => analysis) } as never,
      embedding,
    });
    expect(idempotent.entityVectors).toMatchObject({ skipped: true, reason: "signature-match" });
    const sidecar = readEntityVectors(root);
    expect(sidecar?.model).toBe("mock-embed");
    expect(sidecar?.dimensions).toBe(3);
    expect(
      sidecar?.entries.some(
        (e) => e.kind === "entity" && e.text.includes("SharedWidget") && e.text.includes("pages:"),
      ),
    ).toBe(true);
    expect(sidecar?.entries.some((e) => e.kind === "triple" && e.text.includes("uses"))).toBe(true);

    // Reindex regenerates the sidecar from existing entity edges.
    rmSync(entityVectorsPath(root));
    await mgr.reindex("w", embedding);
    expect(readEntityVectors(root)?.entries.length).toBe(sidecar?.entries.length);

    // Entity-ppr keeps entity/triple vector seeds closed at the default weight
    // 0: only entityPprVectorSeedWeight > 0 activates them.
    const closed = await mgr.search("w", "SharedWidget routing", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding,
      rewrite: null,
      graphMode: "entity-ppr",
    });
    const shape = (r: typeof closed) =>
      r.results.map((h) => ({ path: h.path, score: h.score, hop: h.hop }));

    // Entity-ppr with vector seeds enabled embeds the query, takes top-K
    // entity/triple nodes as extra PPR seeds and ranks the two-hop Beta page
    // into top-K.
    const res = await mgr.search("w", "SharedWidget routing", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding,
      rewrite: null,
      graphMode: "entity-ppr",
      entityPprVectorSeedWeight: 1,
    });
    expect(res.results[0].path).toBe("wiki/concepts/beta.md");
    expect(res.results.some((r) => r.path === "wiki/concepts/alpha.md")).toBe(true);

    // hop>0 without graphMode defaults to entity-ppr (same result as explicit).
    const defaultRes = await mgr.search("w", "SharedWidget routing", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding,
      rewrite: null,
      entityPprVectorSeedWeight: 1,
    });
    expect(shape(defaultRes)).toEqual(shape(res));

    // Without the sidecar, weight 1 falls back to the weight-0 result.
    rmSync(entityVectorsPath(root));
    const noSidecar = await mgr.search("w", "SharedWidget routing", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding,
      rewrite: null,
      graphMode: "entity-ppr",
      entityPprVectorSeedWeight: 1,
    });
    expect(shape(noSidecar)).toEqual(shape(closed));
  });

  it("uses baseline BM25 page seeds for entity-ppr expansion when embedding is enabled", async () => {
    const { root, dataDir, mgr } = setup();
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const json = JSON.parse(body) as { input: string[] };
        const data = json.input.map((text, index) => {
          const lower = text.toLowerCase();
          const exact =
            lower.includes("sharedwidget routing") || lower.includes("vectoronly");
          return { index, embedding: [exact ? 1 : 0.2, 0, 0.1] };
        });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const embedding: EmbeddingConfig = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "mock-embed",
      dimensions: 3,
    };
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      void new Promise<void>((resolve) => server.close(() => resolve()));
    };
    // Vector-only distractor page: no query terms in BM25, links to Gamma.
    writeFileSync(
      join(root, "raw", "sources", "vectoronly.md"),
      "Zeta vectoronly content linked to Gamma.",
    );
    writeFileSync(
      join(root, "wiki", "concepts", "zeta.md"),
      buildPage(
        { type: "concept", title: "Zeta", sources: ["vectoronly.md"] },
        "Vectoronly links to [[Gamma]].",
      ),
    );
    await mgr.reindex("w", embedding);
    const analysis =
      '```json\n{"entities":[{"name":"SharedWidget","type":"component"}],"relations":[{"source":"Alpha","target":"SharedWidget","label":"uses","kind":"uses"}]}\n```';
    await mgr.backfillEntityGraph("w", llm, {
      llm: { chat: vi.fn(async () => analysis) } as never,
    });
    const baseOpts = {
      hop: 2,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 3,
      graphMode: "entity-ppr" as const,
      entityPprVectorSeedWeight: 0,
    };
    const noEmbedding = await mgr.search("w", "SharedWidget routing", 10, {
      ...baseOpts,
      embedding: null,
    });
    const embedded = await mgr.search("w", "SharedWidget routing", 10, {
      ...baseOpts,
      embedding,
    });
    expect(embedded.results.map((r) => r.path)).toEqual(
      noEmbedding.results.map((r) => r.path),
    );
    expect(embedded.results.map((r) => r.score)).toEqual(
      noEmbedding.results.map((r) => r.score),
    );
    // Disabling the BM25-seed path lets the vector-only page seed the graph
    // and pull its linked Gamma page into results.
    const hybridSeeds = await mgr.search("w", "SharedWidget routing", 10, {
      ...baseOpts,
      embedding,
      entityPprBm25Seeds: false,
    });
    expect(hybridSeeds.results.some((r) => r.path === "wiki/concepts/gamma.md")).toBe(
      true,
    );
    expect(embedded.results.some((r) => r.path === "wiki/concepts/gamma.md")).toBe(
      false,
    );
  });

  it("filters structural/generic pages from entity-ppr results but leaves default PPR unchanged", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    writeFileSync(
      join(root, "wiki", "index.md"),
      buildPage(
        { type: "index", title: "SharedWidget Index", sources: ["spec.md"] },
        "SharedWidget SharedWidget SharedWidget directory links to everything.",
      ),
    );
    writeFileSync(
      join(root, "wiki", "overview.md"),
      buildPage(
        { type: "overview", title: "SharedWidget Overview", sources: ["spec.md"] },
        "SharedWidget overview of the wiki.",
      ),
    );
    writeFileSync(
      join(root, "wiki", "concepts", "index.md"),
      buildPage(
        { type: "concept", title: "SharedWidget Concept Index", sources: ["spec.md"] },
        "SharedWidget concept slug index page.",
      ),
    );
    await mgr.reindex("w");

    const defaultRes = await mgr.search("w", "SharedWidget", 5, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      embedding: null,
    });
    const pprRes = await mgr.search("w", "SharedWidget", 5, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      embedding: null,
      graphMode: "ppr",
    });
    // Explicit legacy ppr remains available.
    expect(pprRes.results.map((r) => r.path)).toContain("wiki/index.md");

    // Default structural filter is off (2b85a9b parity): structural pages stay.
    const entityDefaultRes = await mgr.search("w", "SharedWidget", 5, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      embedding: null,
      graphMode: "entity-ppr",
    });
    // Default graph mode for hop>0 is entity-ppr.
    expect(defaultRes.results.map((r) => r.path)).toEqual(entityDefaultRes.results.map((r) => r.path));
    expect(defaultRes.results.map((r) => r.score)).toEqual(entityDefaultRes.results.map((r) => r.score));
    expect(entityDefaultRes.results.map((r) => r.path)).toContain("wiki/index.md");

    const entityRes = await mgr.search("w", "SharedWidget", 5, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      embedding: null,
      graphMode: "entity-ppr",
      entityPprStructuralFilter: true,
    });
    const paths = entityRes.results.map((r) => r.path);
    expect(paths).not.toContain("wiki/index.md");
    expect(paths).not.toContain("wiki/overview.md");
    expect(paths).not.toContain("wiki/concepts/index.md");
    expect(paths).toContain("wiki/concepts/alpha.md");
    expect(paths).toContain("wiki/concepts/beta.md");
  });

  it("seeds entity-ppr lexically without embeddings when query names an entity node", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    withWriteDb(root, (db) =>
      writeEntityEdges(db, [
        {
          source_id: "concepts/alpha",
          target_id: "entity:hiddenbridge",
          label: "HiddenBridge",
          kind: "mention",
          source_file: "spec.md",
          source_chunk: "spec.md#0",
          weight: 1,
        },
        {
          source_id: "concepts/beta",
          target_id: "entity:hiddenbridge",
          label: "HiddenBridge",
          kind: "mention",
          source_file: "spec.md",
          source_chunk: "spec.md#0",
          weight: 1,
        },
      ]),
    );
    // Pages do not contain HiddenBridge, so BM25 seeds only Gamma; entity-ppr
    // still reaches Alpha/Beta via the lexical entity seed (no embedding).
    const res = await mgr.search("w", "Gamma HiddenBridge", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
      graphMode: "entity-ppr",
    });
    const paths = res.results.map((r) => r.path);
    expect(paths).toContain("wiki/concepts/alpha.md");
    expect(paths).toContain("wiki/concepts/beta.md");

    // seedDecay scales frozen hop=0 page seeds before entity-ppr fusion so
    // entity-bridge discoveries can outrank the original BM25 seed.
    const decayed = await mgr.search("w", "Gamma HiddenBridge", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
      graphMode: "entity-ppr",
      entityPprSeedDecay: 0,
    });
    const decayedPaths = decayed.results.map((r) => r.path);
    expect(decayedPaths[0]).not.toBe("wiki/concepts/gamma.md");
    expect(decayedPaths).toContain("wiki/concepts/alpha.md");
    expect(decayedPaths).toContain("wiki/concepts/beta.md");

    // seedFloor sets a minimum hop=0 decay (effective decay = max(decay, floor)):
    // floor=1 preserves the original seed score so the direct BM25 seed stays top.
    const floored = await mgr.search("w", "Gamma HiddenBridge", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
      graphMode: "entity-ppr",
      entityPprSeedDecay: 0,
      entityPprSeedFloor: 1,
    });
    expect(floored.results.map((r) => r.path)[0]).toBe("wiki/concepts/gamma.md");

    // page/entity scale adjust the pre-fusion balance of page-PPR vs entity-PPR
    // scores (defaults 1 keep parity).
    const pageScaled = await mgr.search("w", "Gamma HiddenBridge", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
      graphMode: "entity-ppr",
      entityPprSeedDecay: 0,
      entityPprSeedFloor: 0.1,
      entityPprPageScale: 100,
    });
    expect(pageScaled.results.map((r) => r.path)[0]).toBe("wiki/concepts/gamma.md");
    const entityScaled = await mgr.search("w", "Gamma HiddenBridge", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
      graphMode: "entity-ppr",
      entityPprSeedDecay: 0,
      entityPprSeedFloor: 0.1,
      entityPprPageScale: 0.1,
      entityPprEntityScale: 100,
    });
    expect(entityScaled.results.map((r) => r.path)[0]).not.toBe("wiki/concepts/gamma.md");
  });

  it("defaults entity-ppr seed decay to 0.12, uses all BM25 seeds without seedLimit, and keeps other graph modes unchanged", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-decay-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-decay-data-"));
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, "corpus.md"), "# Corpus\n\nSeed material.\n");
    writeFileSync(
      join(concepts, "seed-a.md"),
      buildPage(
        { type: "concept", title: "Seed Alpha", sources: ["corpus.md"] },
        "decaytoken decaytoken decaytoken alpha.",
      ),
    );
    writeFileSync(
      join(concepts, "seed-b.md"),
      buildPage(
        { type: "concept", title: "Seed Beta", sources: ["corpus.md"] },
        "decaytoken decaytoken beta.",
      ),
    );
    writeFileSync(
      join(concepts, "seed-c.md"),
      buildPage(
        { type: "concept", title: "Seed Gamma", sources: ["corpus.md"] },
        "decaytoken gamma.",
      ),
    );
    writeFileSync(
      join(concepts, "hidden.md"),
      buildPage(
        { type: "concept", title: "Hidden Target", sources: ["corpus.md"] },
        "Reached through HiddenBridge.",
      ),
    );
    const mgr = createWikiSourceManager(dataDir);
    mgr.register({ name: "w", path: root });
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    withWriteDb(root, (db) =>
      writeEntityEdges(db, [
        {
          source_id: "concepts/seed-c",
          target_id: "entity:hiddenbridge",
          label: "HiddenBridge",
          kind: "mention",
          source_file: "corpus.md",
          source_chunk: "corpus.md#0",
          weight: 1,
        },
        {
          source_id: "concepts/hidden",
          target_id: "entity:hiddenbridge",
          label: "HiddenBridge",
          kind: "mention",
          source_file: "corpus.md",
          source_chunk: "corpus.md#0",
          weight: 1,
        },
      ]),
    );

    const baseOpts = {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0,
      embedding: null,
      graphMode: "entity-ppr" as const,
    };
    const defaults = await mgr.search("w", "decaytoken", 10, baseOpts);
    const defaultPaths = defaults.results.map((r) => r.path);
    // seedLimit omitted: all three BM25 seeds feed entity-ppr, so the third
    // seed's bridge reaches hidden.md.
    expect(defaultPaths).toContain("wiki/concepts/hidden.md");

    const limited = await mgr.search("w", "decaytoken", 10, { ...baseOpts, seedLimit: 2 });
    expect(limited.results.map((r) => r.path)).not.toContain("wiki/concepts/hidden.md");

    const explicit012 = await mgr.search("w", "decaytoken", 10, {
      ...baseOpts,
      entityPprSeedDecay: 0.12,
    });
    const shape = (res: typeof defaults) =>
      res.results.map((r) => ({ path: r.path, score: r.score, hop: r.hop }));
    expect(shape(defaults)).toEqual(shape(explicit012));

    const defaultMode = await mgr.search("w", "decaytoken", 10, {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0,
      embedding: null,
    });
    expect(shape(defaultMode)).toEqual(shape(defaults));

    const noDecay = await mgr.search("w", "decaytoken", 10, {
      ...baseOpts,
      entityPprSeedDecay: 1,
    });
    const seedScore = (res: typeof defaults) =>
      res.results.find((r) => r.path === "wiki/concepts/seed-a.md")?.score ?? 0;
    expect(seedScore(defaults)).toBeLessThan(seedScore(noDecay));

    // Non-entity modes ignore entityPprSeedDecay entirely (35e parity).
    for (const graphMode of ["ppr", "ppr-pure", "bfs"] as const) {
      const opts = {
        hop: 2,
        multihopEnabled: false,
        decay: 0.8,
        minScore: 0.01,
        seedLimit: 1,
        embedding: null,
        graphMode,
      };
      const plain = await mgr.search("w", "decaytoken", 10, opts);
      const withDecay = await mgr.search("w", "decaytoken", 10, {
        ...opts,
        entityPprSeedDecay: 0.12,
      });
      expect(shape(withDecay)).toEqual(shape(plain));
    }
  });

  it("uses reranked seeds for entity-ppr expansion and rank order when hop > 0", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    withWriteDb(root, (db) =>
      writeEntityEdges(db, [
        {
          source_id: "concepts/alpha",
          target_id: "entity:bridge",
          label: "Bridge",
          kind: "mention",
          source_file: "spec.md",
          source_chunk: "spec.md#0",
          weight: 1,
        },
        {
          source_id: "concepts/beta",
          target_id: "entity:bridge",
          label: "Bridge",
          kind: "mention",
          source_file: "spec.md",
          source_chunk: "spec.md#0",
          weight: 1,
        },
      ]),
    );
    const baseOpts = {
      hop: 2,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 2,
      embedding: null,
      graphMode: "entity-ppr" as const,
    };
    const withoutRerank = await mgr.search("w", "SharedWidget rendering", 5, baseOpts);
    expect(withoutRerank.results[0].path).toBe("wiki/concepts/beta.md");

    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { documents: string[] };
      const results = body.documents
        .map((_, index) => ({ index, relevance_score: index }))
        .reverse();
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const reranked = await mgr.search("w", "SharedWidget rendering", 5, {
      ...baseOpts,
      rerank: {
        baseUrl: "https://rerank.example/v1",
        model: "m-entity",
        fetchImpl: fetchImpl as never,
      },
    });
    expect(fetchImpl).toHaveBeenCalled();
    expect(reranked.results[0].path).toBe("wiki/concepts/alpha.md");
  });

  it("reranks the entity-ppr fused candidate pool when entityPprRerank is enabled and falls back on failure", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");
    withWriteDb(root, (db) =>
      writeEntityEdges(db, [
        {
          source_id: "concepts/alpha",
          target_id: "entity:hiddenbridge",
          label: "HiddenBridge",
          kind: "mention",
          source_file: "spec.md",
          source_chunk: "spec.md#0",
          weight: 1,
        },
        {
          source_id: "concepts/beta",
          target_id: "entity:hiddenbridge",
          label: "HiddenBridge",
          kind: "mention",
          source_file: "spec.md",
          source_chunk: "spec.md#0",
          weight: 1,
        },
      ]),
    );
    const baseOpts = {
      hop: 2,
      multihopEnabled: false,
      decay: 0.8,
      minScore: 0.01,
      seedLimit: 1,
      embedding: null,
      graphMode: "entity-ppr" as const,
    };
    const query = "Gamma HiddenBridge";
    const withoutRerank = await mgr.search("w", query, 10, baseOpts);
    const basePaths = withoutRerank.results.map((r) => r.path);
    expect(basePaths.length).toBeGreaterThan(1);
    expect(basePaths).toContain("wiki/concepts/alpha.md");
    expect(basePaths).toContain("wiki/concepts/beta.md");

    const prompts: string[] = [];
    const chat = vi.fn(async (params: { prompt?: string }) => {
      const prompt = String(params.prompt ?? "");
      prompts.push(prompt);
      const ids = [...prompt.matchAll(/^<<<CANDIDATE id=(\d+)>>>/gm)].map((m) => Number(m[1]));
      return JSON.stringify([...ids].reverse());
    });
    const listwise = (model: string, topN = 20) => ({
      mode: "listwise" as const,
      baseUrl: "https://chat.example/v1",
      model,
      apiKey: "k",
      topN,
      fusionMode: "full" as const,
      client: { chat },
    });

    // Knob off: single seed skips the top-level rerank; entity fusion order kept.
    const off = await mgr.search("w", query, 10, {
      ...baseOpts,
      rerank: listwise("entity-ppr-off", 1),
    });
    expect(chat).toHaveBeenCalledTimes(0);
    expect(off.results.map((r) => r.path)).toEqual(basePaths);

    // Knob on: reranks the fused entity-ppr candidate pool (reversed).
    chat.mockClear();
    prompts.length = 0;
    const on = await mgr.search("w", query, 10, {
      ...baseOpts,
      rerank: listwise("entity-ppr-on", 1),
      entityPprRerank: true,
    });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(prompts[0]).toContain("<<<CANDIDATE id=0>>>");
    expect(prompts[0]).toContain("<<<CANDIDATE id=1>>>");
    expect(on.results[0].path).not.toBe(basePaths[0]);

    // Candidate pool cap: pool of one skips entity rerank.
    chat.mockClear();
    prompts.length = 0;
    const capped = await mgr.search("w", query, 10, {
      ...baseOpts,
      rerank: listwise("entity-ppr-capped", 1),
      entityPprRerank: true,
      entityPprRerankCandidates: 1,
    });
    expect(chat).toHaveBeenCalledTimes(0);
    expect(capped.results.map((r) => r.path)).toEqual(basePaths);

    // Entity rerank failure falls back to the original fusion order.
    const failChat = vi.fn(async () => {
      throw new Error("timeout");
    });
    const failed = await mgr.search("w", query, 10, {
      ...baseOpts,
      rerank: {
        mode: "listwise" as const,
        baseUrl: "https://chat.example/v1",
        model: "entity-ppr-fail",
        apiKey: "k",
        topN: 1,
        fusionMode: "full" as const,
        client: { chat: failChat },
      },
      entityPprRerank: true,
    });
    expect(failChat).toHaveBeenCalledTimes(1);
    expect(failed.results.map((r) => r.path)).toEqual(
      withoutRerank.results.map((r) => r.path),
    );
    expect(failed.results.map((r) => r.score)).toEqual(
      withoutRerank.results.map((r) => r.score),
    );
  });

  it("deterministic keyword expansion fuses BM25 under the gate and leaves hybrid ranking unchanged", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-detkw-"));
    const dataDir = mkdtempSync(join(tmpdir(), "wiki-detkw-data-"));
    const concepts = join(root, "wiki", "concepts");
    const sources = join(root, "raw", "sources");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, "corpus.md"), "# Corpus\n\n缓存与隐藏扩展词材料。\n");
    for (let i = 1; i <= 5; i++) {
      writeFileSync(
        join(concepts, `hit${i}.md`),
        buildPage(
          { type: "concept", title: `缓存命中 ${i}`, sources: ["corpus.md"] },
          `缓存 缓存 缓存 命中页面 ${i}。`,
        ),
      );
    }
    writeFileSync(
      join(concepts, "hidden.md"),
      buildPage(
        { type: "concept", title: "隐藏目标", sources: ["corpus.md"] },
        "何设是隐藏扩展词，不含缓存。",
      ),
    );
    const mgr = createWikiSourceManager(dataDir);
    mgr.register({ name: "w", path: root });
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    await mgr.reindex("w");

    const baseline = await mgr.search("w", "缓存如何设计", 5, { embedding: null, rewrite: null });
    expect(baseline.results.map((r) => r.path)).not.toContain("wiki/concepts/hidden.md");
    expect(baseline.results[0].score).toBeGreaterThan(0);

    // Default search has no rewrite opt-in: deterministic expansion must not
    // change the baseline BM25 ranking (54a3068 parity).
    const defaultRes = await mgr.search("w", "缓存如何设计", 5, { embedding: null });
    expect(defaultRes.results.map((r) => r.path)).toEqual(
      baseline.results.map((r) => r.path),
    );
    expect(defaultRes.results.map((r) => r.score)).toEqual(
      baseline.results.map((r) => r.score),
    );

    // disabled LLM rewrite config must not activate deterministic expansion.
    const disabledLlm = await mgr.search("w", "缓存如何设计", 5, {
      embedding: null,
      llm: { ...llm, rewriteEnabled: false, rewriteKeywordsSource: "deterministic" },
    });
    expect(disabledLlm.results.map((r) => r.path)).toEqual(
      baseline.results.map((r) => r.path),
    );

    // Explicit opt-in: the "何设" 2-gram (crossing the jieba boundary in the
    // original query) recalls the hidden target page.
    const expanded = await mgr.search("w", "缓存如何设计", 5, {
      embedding: null,
      rewrite: { mode: "keywords", keywordsSource: "deterministic" },
    });
    expect(expanded.results[0].path).toBe(baseline.results[0].path);
    expect(expanded.results.map((r) => r.path)).toContain("wiki/concepts/hidden.md");

    // Keyword fusion can be disabled via options or llm config.
    const noFusion = await mgr.search("w", "缓存如何设计", 5, {
      embedding: null,
      rewrite: { mode: "keywords", keywordsSource: "deterministic" },
      rewriteKeywordFusion: false,
    });
    expect(noFusion.results.map((r) => r.path)).not.toContain("wiki/concepts/hidden.md");
    const llmNoFusion = await mgr.search("w", "缓存如何设计", 5, {
      embedding: null,
      llm: {
        ...llm,
        rewriteEnabled: true,
        rewriteKeywordsSource: "deterministic",
        rewriteKeywordFusion: false,
      },
    });
    expect(llmNoFusion.results.map((r) => r.path)).not.toContain("wiki/concepts/hidden.md");

    // cfg.maxKeywords limits deterministic expansion.
    const limited = await mgr.search("w", "缓存如何设计", 5, {
      embedding: null,
      rewrite: { mode: "keywords", keywordsSource: "deterministic", maxKeywords: 2 },
    });
    expect(limited.results.map((r) => r.path)).not.toContain("wiki/concepts/hidden.md");

    // Gate above the baseline top1 score skips keyword fusion.
    const gated = await mgr.search("w", "缓存如何设计", 5, {
      embedding: null,
      rewrite: { mode: "keywords", keywordsSource: "deterministic" },
      rewriteKeywordGateScore: baseline.results[0].score * 0.5,
    });
    expect(gated.results.map((r) => r.path)).not.toContain("wiki/concepts/hidden.md");

    // Hybrid branch fuses the pre-expansion BM25 list, so deterministic
    // keywords must not change the hybrid ranking or scores.
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const parsed = JSON.parse(body) as { input?: string | string[] };
        const input = Array.isArray(parsed.input) ? parsed.input : [parsed.input ?? ""];
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          data: input.map((_, index) => ({ index, embedding: [1, 0] })),
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const embeddingCfg: EmbeddingConfig = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "mock-embed",
      dimensions: 2,
    };
    try {
      await mgr.reindex("w", embeddingCfg);
      const hybridBase = await mgr.search("w", "缓存如何设计", 5, {
        embedding: embeddingCfg,
        rewrite: null,
      });
      const hybridDefault = await mgr.search("w", "缓存如何设计", 5, { embedding: embeddingCfg });
      expect(hybridBase.results.length).toBeGreaterThan(0);
      // Hybrid keyword fusion is on by default (weight 0.5): it adds
      // keyword-expanded BM25 lists as extra weighted RRF rankings.
      expect(hybridDefault.results.map((r) => r.path)).not.toEqual(
        hybridBase.results.map((r) => r.path),
      );
      expect(hybridDefault.results.map((r) => r.path)).toContain("wiki/concepts/hidden.md");
      const hybridOff = await mgr.search("w", "缓存如何设计", 5, {
        embedding: embeddingCfg,
        hybridKeywordsFusion: false,
      });
      expect(hybridOff.results.map((r) => r.path)).toEqual(
        hybridBase.results.map((r) => r.path),
      );
      expect(hybridOff.results.map((r) => r.score)).toEqual(
        hybridBase.results.map((r) => r.score),
      );

      // Explicit opt-in reproduces the default behavior.
      const hybridOn = await mgr.search("w", "缓存如何设计", 5, {
        embedding: embeddingCfg,
        rewrite: { mode: "keywords", keywordsSource: "deterministic" },
        hybridKeywordsFusion: true,
      });
      expect(hybridOn.results.map((r) => r.path)).toEqual(
        hybridDefault.results.map((r) => r.path),
      );
      expect(hybridOn.results.map((r) => r.score)).toEqual(
        hybridDefault.results.map((r) => r.score),
      );
      expect(hybridOn.results.map((r) => r.path)).not.toEqual(
        hybridBase.results.map((r) => r.path),
      );
      expect(hybridOn.results.map((r) => r.path)).toContain("wiki/concepts/hidden.md");
      const hybridWeightZero = await mgr.search("w", "缓存如何设计", 5, {
        embedding: embeddingCfg,
        rewrite: { mode: "keywords", keywordsSource: "deterministic" },
        hybridKeywordsFusion: true,
        hybridKeywordsWeight: 0,
      });
      expect(hybridWeightZero.results.map((r) => r.path)).toEqual(
        hybridBase.results.map((r) => r.path),
      );
      const hybridLlmOn = await mgr.search("w", "缓存如何设计", 5, {
        embedding: embeddingCfg,
        llm: {
          ...llm,
          rewriteEnabled: true,
          rewriteKeywordsSource: "deterministic",
          hybridKeywordsFusion: true,
        },
      });
      expect(hybridLlmOn.results.map((r) => r.path)).toEqual(
        hybridOn.results.map((r) => r.path),
      );
      // The hybrid env flag alone (without LLM rewriteEnabled) still enables
      // deterministic keyword expansion for the hybrid list.
      const hybridStandalone = await mgr.search("w", "缓存如何设计", 5, {
        embedding: embeddingCfg,
        hybridKeywordsFusion: true,
      });
      expect(hybridStandalone.results.map((r) => r.path)).toEqual(
        hybridOn.results.map((r) => r.path),
      );
      // ...while the pure BM25 path stays byte-identical to baseline.
      const bm25HybridFlag = await mgr.search("w", "缓存如何设计", 5, {
        embedding: null,
        hybridKeywordsFusion: true,
      });
      expect(bm25HybridFlag.results.map((r) => r.path)).toEqual(
        baseline.results.map((r) => r.path),
      );
      expect(bm25HybridFlag.results.map((r) => r.score)).toEqual(
        baseline.results.map((r) => r.score),
      );

      // LLM_HYBRID_KEYWORDS_CANDIDATES: without rerank the output is unchanged.
      const candidatesNoRerank = await mgr.search("w", "缓存如何设计", 5, {
        embedding: embeddingCfg,
        rewrite: { mode: "keywords", keywordsSource: "deterministic" },
        hybridKeywordsFusion: false,
        hybridKeywordsCandidates: true,
      });
      expect(candidatesNoRerank.results.map((r) => r.path)).toEqual(
        hybridBase.results.map((r) => r.path),
      );
      expect(candidatesNoRerank.results.map((r) => r.score)).toEqual(
        hybridBase.results.map((r) => r.score),
      );
      // Even with default hybrid keyword fusion on, the candidate knob alone
      // does not change ordering while rerank is off.
      const candidatesNoRerankDefault = await mgr.search("w", "缓存如何设计", 5, {
        embedding: embeddingCfg,
        hybridKeywordsCandidates: true,
      });
      expect(candidatesNoRerankDefault.results.map((r) => r.path)).toEqual(
        hybridDefault.results.map((r) => r.path),
      );
      expect(candidatesNoRerankDefault.results.map((r) => r.score)).toEqual(
        hybridDefault.results.map((r) => r.score),
      );

      const rerankChat = vi.fn(async (params: { prompt?: string }) => {
        const prompt = String(params.prompt ?? "");
        const ids = [...prompt.matchAll(/^<<<CANDIDATE id=(\d+)>>>/gm)].map((m) => Number(m[1]));
        const hiddenId = [...prompt.matchAll(/^\[(\d+)\] 隐藏目标/gm)].map((m) => Number(m[1]))[0];
        const order =
          hiddenId !== undefined ? [hiddenId, ...ids.filter((id) => id !== hiddenId)] : ids;
        return JSON.stringify(order);
      });
      const listwiseRerank = (model: string) => ({
        mode: "listwise" as const,
        baseUrl: "https://chat.example/v1",
        model,
        apiKey: "k",
        topN: 2,
        fusionMode: "full" as const,
        hybridSafe: false,
        client: { chat: rerankChat },
      });

      // Without the knob the keyword-expanded hidden page is not a rerank candidate.
      rerankChat.mockClear();
      const rerankOnly = await mgr.search("w", "缓存如何设计", 5, {
        embedding: embeddingCfg,
        rewrite: { mode: "keywords", keywordsSource: "deterministic" },
        rerank: listwiseRerank("hybrid-cand-off"),
        hybridKeywordsFusion: false,
      });
      const rerankOnlyPrompts = rerankChat.mock.calls
        .map((c) => String((c[0] as { prompt?: string }).prompt ?? ""))
        .join("\n");
      expect(rerankOnlyPrompts).not.toContain("隐藏目标");
      expect(rerankOnly.results[0].path).not.toBe("wiki/concepts/hidden.md");

      // With the knob, the keyword-expanded hidden page joins the candidate pool
      // (no RRF weight fusion) and wins the rerank.
      rerankChat.mockClear();
      const rerankWithCandidates = await mgr.search("w", "缓存如何设计", 5, {
        embedding: embeddingCfg,
        rewrite: { mode: "keywords", keywordsSource: "deterministic" },
        rerank: listwiseRerank("hybrid-cand-on"),
        hybridKeywordsFusion: false,
        hybridKeywordsCandidates: true,
      });
      const rerankWithPrompts = rerankChat.mock.calls
        .map((c) => String((c[0] as { prompt?: string }).prompt ?? ""))
        .join("\n");
      expect(rerankWithPrompts).toContain("隐藏目标");
      expect(rerankWithCandidates.results[0].path).toBe("wiki/concepts/hidden.md");
    } finally {
      server.close();
    }
  });
  it("uses query-focused multi-hop retrieval by default for entity-ppr and supports legacy fallback", async () => {
    const { root, dataDir, mgr } = setup();
    cleanup = () => {
      mgr.remove("w");
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    };
    writeFileSync(
      join(root, "wiki", "concepts", "seed.md"),
      buildPage({ type: "concept", title: "Seed Page" }, "needleterm links to [[concepts/bridge]]."),
    );
    writeFileSync(
      join(root, "wiki", "concepts", "bridge.md"),
      buildPage({ type: "concept", title: "Bridge Page" }, "Bridge links to [[concepts/target]]."),
    );
    writeFileSync(
      join(root, "wiki", "concepts", "target.md"),
      buildPage({ type: "concept", title: "Target Concept" }, "Target is a related concept summary."),
    );
    await mgr.reindex("w");

    const opts = { hop: 2, decay: 0.8, minScore: 0.01, embedding: null };
    const multi = await mgr.search("w", "needleterm", 5, {
      ...opts,
      graphMode: "entity-ppr",
    });
    const target = multi.results.find((r) => r.path === "wiki/concepts/target.md");
    expect(target).toBeDefined();
    expect(target!.hop).toBe(2);
    expect(target!.via).toBe("Bridge Page");

    const alias = await mgr.search("w", "needleterm", 5, {
      ...opts,
      graphMode: "multihop",
    });
    expect(alias.results.map((r) => r.path)).toEqual(multi.results.map((r) => r.path));
    expect(alias.results.map((r) => r.score)).toEqual(multi.results.map((r) => r.score));

    const legacy = await mgr.search("w", "needleterm", 5, {
      ...opts,
      graphMode: "entity-ppr",
      multihopEnabled: false,
    });
    expect(legacy.results.length).toBeGreaterThan(0);
    expect(legacy.results.some((r) => r.path === "wiki/concepts/seed.md")).toBe(true);

    const hop0 = await mgr.search("w", "needleterm", 5, { hop: 0, embedding: null });
    expect(hop0.results.every((r) => r.hop === 0)).toBe(true);
    expect(hop0.results.some((r) => r.path === "wiki/concepts/target.md")).toBe(false);
  });

});

function n0(n: number): number {
  return n;
}
