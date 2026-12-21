/**
 * run-wiki-eval.ts — offline wiki retrieval eval (`npm run eval:wiki`).
 *
 * Builds a temporary wiki from `eval/wiki-eval-set.json`, indexes it without
 * calling the ingestion LLM (register + reindex), then compares:
 *   - baseline: pure BM25 (no embedding);
 *   - hybrid:   BM25 + vector recall, RRF-fused.
 *
 * Embedding backend selection:
 *   1. `LLM_EMBEDDING_*` env configured → real OpenAI-compatible endpoint.
 *   2. otherwise (or with --mock-embedding) → deterministic concept-vector mock.
 *      The mock is a lexical concept map, not a neural model; it exists so CI
 *      can exercise the hybrid path offline and is labelled as synthetic.
 *
 * Outputs recall@5 and MRR for both runs, plus per-query deltas.
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createWikiSourceManager } from "../src/engines/wiki/manager.js";
import { buildPage } from "../src/engines/wiki/ingest-v2/frontmatter.js";
import type { SearchResponse, WikiPage } from "../src/engines/wiki/types.js";
import type { ChunkExtraction } from "../src/engines/wiki/ingest-v2/index.js";
import { embeddingFromLlmConfig, type EmbeddingConfig } from "../src/engines/wiki/embedding.js";
import { buildEntityGraphEdges } from "../src/engines/wiki/entity-graph.js";
import { evictWikiDb, withWriteDb, writeEntityEdges } from "../src/engines/wiki/index-db.js";
import { generateEntityVectors } from "../src/engines/wiki/entity-vectors.js";
import { rerankFromLlmConfig, type RerankConfig } from "../src/engines/wiki/rerank.js";
import { rewriteFromLlmConfig, type QueryRewriteConfig } from "../src/engines/wiki/query-rewrite.js";
import { loadConfig } from "../src/config.js";

interface EvalDoc {
  id: string;
  type?: string;
  title: string;
  /** Synthetic docs: inline text. Real corpus docs: repo-relative path. */
  source?: string;
  sourceText?: string;
  body?: string;
  path?: string;
  /** Optional graph edges for PPR evaluation (target page ids). */
  links?: string[];
  /** Synthetic entity extraction fixture for local entity-graph PPR eval. */
  entities?: Array<string | { name: string; type?: string; aliases?: string[] }>;
  relations?: Array<{ source: string; target: string; label?: string; kind?: string }>;
}

interface EvalQuery {
  query: string;
  expected: string[];
  kind?: string;
  /** >0 marks a relation query used for the PPR vs legacy-BFS comparison. */
  hop?: number;
}

interface EvalSet {
  docs: EvalDoc[];
  queries: EvalQuery[];
}

const MOCK_CONCEPTS: RegExp[][] = [
  [/latency/i, /延迟/, /响应时间/, /尾延迟/, /response time/i, /slow/i, /慢/],
  [/cache/i, /缓存/, /命中率/, /hit ratio/i, /雪崩/, /avalanche/i],
  [/redis/i, /内存数据库/, /键值/, /key-value/i, /in-memory/i],
  [/eviction/i, /淘汰/, /lru/i, /lfu/i, /least recently used/i, /最近最少使用/],
  [/bm25/i, /rrf/i, /vector/i, /向量/, /语义/, /semantic/i, /hybrid/i, /融合/],
  [/consisten/i, /一致性/, /quorum/i, /共识/],
  [/rate.?limit/i, /限流/, /token bucket/i, /令牌桶/],
  [/observab/i, /tracing/i, /metrics/i, /可观测/, /调用链/, /监控/],
];
const MOCK_ENTITY_CONCEPTS: RegExp[][] = [
  [/SharedWidget/i, /Alpha/, /Beta/, /Gateway/i, /路由中枢/, /渲染上下文/],
  [/CachePolicy/i, /Gamma/, /Delta/, /Scheduler/i, /缓存策略/, /调度集成/],
  [/MetricsSink/i, /Omega/, /Monitor/i, /告警通道/],
];

function mockVector(text: string, concepts: RegExp[][] = MOCK_CONCEPTS): number[] {
  const vec = new Array(concepts.length).fill(0);
  for (let i = 0; i < concepts.length; i++) {
    if (concepts[i].some((re) => re.test(text))) vec[i] = 1;
  }
  if (vec.every((v) => v === 0)) vec[concepts.length - 1] = 0.2;
  const norm = Math.sqrt(vec.reduce((a, v) => a + v * v, 0)) || 1;
  return vec.map((v) => v / norm);
}

async function startMockEmbeddingServer(
  extraConcepts: RegExp[][] = [],
): Promise<{ config: EmbeddingConfig; close: () => Promise<void> }> {
  const concepts = [...MOCK_CONCEPTS, ...extraConcepts];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        const json = JSON.parse(body || "{}") as { input?: string | string[] };
        const inputs = Array.isArray(json.input) ? json.input : [json.input ?? ""];
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            data: inputs.map((text, index) => ({ index, embedding: mockVector(text, concepts) })),
          }),
        );
      } catch (err) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: String(err) }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    config: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "eval-mock-concepts", dimensions: concepts.length },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function resultId(path: string): string {
  return path.replace(/^wiki\//, "").replace(/\.md$/, "");
}

interface Metrics {
  recall: number;
  k: number;
  mrr: number;
  misses: string[];
  evidenceHits: number;
  evidenceExample?: string;
  latenciesMs: number[];
}

async function evaluate(
  queries: EvalQuery[],
  search: (q: string) => Promise<SearchResponse>,
  k = 5,
): Promise<Metrics> {
  let recallHits = 0;
  let reciprocal = 0;
  let evidenceHits = 0;
  let evidenceExample: string | undefined;
  const misses: string[] = [];
  const latenciesMs: number[] = [];
  for (const q of queries) {
    const started = performance.now();
    const res = await search(q.query);
    latenciesMs.push(performance.now() - started);
    const top = res.results.slice(0, k);
    const ids = top.map((r) => resultId(r.path));
    if (process.env.DEBUG_EVAL) {
      console.log(
        `[eval] ${q.query} hop=${q.hop ?? 0} → ${top.map((r) => `${resultId(r.path)}:${r.score.toFixed(3)}`).join(", ")}`,
      );
    }
    const rank = ids.findIndex((id) => q.expected.includes(id));
    if (rank >= 0) {
      recallHits++;
      reciprocal += 1 / (rank + 1);
      const ev = top[rank]?.evidence?.[0];
      if (ev) {
        evidenceHits++;
        evidenceExample ??= `${q.query} → ${ev.file}:${ev.start_line}-${ev.end_line} “${ev.quote.slice(0, 60)}…”`;
      }
    } else {
      misses.push(`${q.query} (expected ${q.expected.join(",")})`);
    }
  }
  return {
    recall: recallHits / Math.max(queries.length, 1),
    k,
    mrr: reciprocal / Math.max(queries.length, 1),
    misses,
    evidenceHits,
    evidenceExample,
    latenciesMs,
  };
}

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function latencyLine(m: Metrics): string {
  return `p50=${percentile(m.latenciesMs, 50).toFixed(1)}ms p95=${percentile(m.latenciesMs, 95).toFixed(1)}ms`;
}

/** Synthetic lexical reranker for offline plumbing checks only (NOT a real cross-encoder). */
function mockRerankConfig(): RerankConfig {
  return {
    baseUrl: "http://mock-rerank.local/v1",
    model: "mock-lexical-rerank",
    topN: 20,
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string; documents?: string[] };
      const q = (body.query ?? "").toLowerCase();
      const docs = body.documents ?? [];
      const results = docs.map((doc, index) => {
        const d = doc.toLowerCase();
        let overlap = 0;
        for (let i = 0; i < q.length - 1; i++) {
          const bigram = q.slice(i, i + 2);
          if (bigram.trim().length > 0 && d.includes(bigram)) overlap += 1;
        }
        return { index, relevance_score: overlap };
      });
      return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  };
}

async function main(): Promise<void> {
  const useMock = process.argv.includes("--mock-embedding") || process.env.EVAL_MOCK_EMBEDDING === "1";
  const useReal = process.argv.includes("--real") || process.env.EVAL_REAL === "1";
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(scriptDir, "..", "..");
  const defaultSet = useReal ? "wiki-real-eval-set.json" : "wiki-eval-set.json";
  const cliPath = process.argv.find((a) => a.endsWith(".json"));
  const evalPath = cliPath ?? join(scriptDir, defaultSet);
  const evalSet = JSON.parse(readFileSync(evalPath, "utf8")) as EvalSet;
  const wantRerank = process.argv.includes("--rerank");
  const wantMockRerank = process.argv.includes("--mock-rerank");
  const wantRewrite = process.argv.includes("--rewrite");
  const rewriteModeArg = process.argv.find((a) => a.startsWith("--rewrite-mode="))?.slice("--rewrite-mode=".length);
  const rewriteModeFlag = process.argv.includes("--hyde")
    ? "hyde"
    : process.argv.includes("--multiquery")
      ? "multiquery"
      : rewriteModeArg;
  const cfg = loadConfig();
  const rerank: RerankConfig | null = wantMockRerank
    ? mockRerankConfig()
    : wantRerank
      ? rerankFromLlmConfig(cfg.llm)
      : null;
  if (wantRerank && !rerank) {
    throw new Error("--rerank requires LLM_RERANK_ENABLED=true and LLM_RERANK_BASE_URL/MODEL.");
  }
  const rewriteBase: QueryRewriteConfig | null = wantRewrite ? rewriteFromLlmConfig(cfg.llm) : null;
  if (wantRewrite && !rewriteBase) {
    throw new Error("--rewrite requires LLM_REWRITE_ENABLED=true plus chat LLM credentials.");
  }
  const rewrite: QueryRewriteConfig | null =
    rewriteBase && rewriteModeFlag
      ? {
          ...rewriteBase,
          mode:
            rewriteModeFlag === "hyde"
              ? "hyde"
              : rewriteModeFlag === "multiquery"
                ? "multiquery"
                : "keywords",
        }
      : rewriteBase;

  const realEmbedding = embeddingFromLlmConfig(cfg.llm);
  if (useReal && !realEmbedding) {
    throw new Error(
      "Real-corpus eval requires LLM_EMBEDDING_BASE_URL/MODEL (and optional API_KEY); refusing to fall back to mock vectors.",
    );
  }
  const useEntityMock = evalPath.includes("entity-eval");
  const mock =
    !useReal && (!realEmbedding || useMock)
      ? await startMockEmbeddingServer(useEntityMock ? MOCK_ENTITY_CONCEPTS : [])
      : null;
  const embedding = useReal ? realEmbedding : (mock?.config ?? realEmbedding);

  const root = mkdtempSync(join(tmpdir(), "wiki-eval-"));
  const dataDir = mkdtempSync(join(tmpdir(), "wiki-eval-data-"));
  const mgr = createWikiSourceManager(dataDir);
  try {
    mkdirSync(join(root, "raw", "sources"), { recursive: true });
    const docById = new Map(evalSet.docs.map((d) => [d.id, d]));
    const evalPages: WikiPage[] = [];
    const entityExtractions: ChunkExtraction[] = [];
    for (const doc of evalSet.docs) {
      const content = doc.path
        ? readFileSync(join(repoRoot, doc.path), "utf8")
        : (doc.sourceText ?? "");
      if (!content.trim()) throw new Error(`empty eval doc ${doc.id} (${doc.path ?? "inline"})`);
      const links = (doc.links ?? []).filter((id) => docById.has(id) && id !== doc.id);
      const linkBlock = links.length > 0 ? `\n\n## Related\n\n${links.map((id) => `[[${id}]]`).join(" ")}\n` : "";
      const body = (doc.path ? content : (doc.body ?? content)) + linkBlock;
      const sourceName = doc.source ?? `${doc.id.replace(/\//g, "-")}.md`;
      const pagePath = join(root, "wiki", `${doc.id}.md`);
      mkdirSync(dirname(pagePath), { recursive: true });
      writeFileSync(
        pagePath,
        buildPage(
          {
            type: doc.type ?? "source",
            title: doc.title,
            description: content.replace(/\s+/g, " ").slice(0, 200),
            sources: [sourceName],
          },
          body,
        ),
      );
      writeFileSync(join(root, "raw", "sources", sourceName), content);
      evalPages.push({
        id: doc.id,
        title: doc.title,
        type: doc.type ?? "source",
        path: pagePath,
        relPath: `wiki/${doc.id}.md`,
        content: body,
        sources: [sourceName],
        links: links,
      });
      if ((doc.entities?.length ?? 0) > 0 || (doc.relations?.length ?? 0) > 0) {
        entityExtractions.push({
          sourceFile: sourceName,
          chunkIndex: 0,
          sourceChunk: `${sourceName}#0`,
          entities: (doc.entities ?? []).map((e) =>
            typeof e === "string" ? { name: e, aliases: [] } : { name: e.name, type: e.type, aliases: e.aliases ?? [] },
          ),
          relations: (doc.relations ?? []).map((r) => ({
            source: r.source,
            target: r.target,
            label: r.label ?? "related",
            kind: r.kind ?? "related",
          })),
        });
      }
    }

    mgr.register({ name: "eval", path: root });
    await mgr.reindex("eval", embedding);
    let entityEdgeCount = 0;
    if (entityExtractions.length > 0) {
      const edges = buildEntityGraphEdges(evalPages, entityExtractions);
      if (edges.length > 0) {
        withWriteDb(root, (db) => writeEntityEdges(db, edges));
        evictWikiDb("eval");
        if (embedding) await generateEntityVectors(root, evalPages, edges, embedding);
        entityEdgeCount = edges.length;
      }
    }

    // Retrieval quality is measured with hop=0 so graph expansion cannot mask it.
    const answerQueries = evalSet.queries.filter((q) => !q.hop);
    const relationQueries = evalSet.queries.filter((q) => (q.hop ?? 0) > 0);

    const baseline = await evaluate(answerQueries, (q) =>
      mgr.search("eval", q, 5, { embedding: null, hop: 0 }),
    );
    const hybrid = await evaluate(answerQueries, (q) =>
      mgr.search("eval", q, 5, { embedding, hop: 0 }),
    );
    const featureOpts = {
      ...(rerank ? { rerank } : {}),
      ...(rewrite ? { rewrite } : {}),
      ...(cfg.llm.hybridKeywordsFusion !== undefined
        ? { hybridKeywordsFusion: cfg.llm.hybridKeywordsFusion }
        : {}),
      ...(cfg.llm.hybridKeywordsWeight !== undefined
        ? { hybridKeywordsWeight: cfg.llm.hybridKeywordsWeight }
        : {}),
      ...(cfg.llm.hybridKeywordsCandidates !== undefined
        ? { hybridKeywordsCandidates: cfg.llm.hybridKeywordsCandidates }
        : {}),
      ...(cfg.llm.entityPprRerank !== undefined
        ? { entityPprRerank: cfg.llm.entityPprRerank }
        : {}),
      ...(cfg.llm.entityPprRerankCandidates !== undefined
        ? { entityPprRerankCandidates: cfg.llm.entityPprRerankCandidates }
        : {}),
    };
    const entityPprTuningOpts = {
      ...(cfg.llm.entityPprSeedFloor !== undefined
        ? { entityPprSeedFloor: cfg.llm.entityPprSeedFloor }
        : {}),
      ...(cfg.llm.entityPprPageScale !== undefined
        ? { entityPprPageScale: cfg.llm.entityPprPageScale }
        : {}),
      ...(cfg.llm.entityPprEntityScale !== undefined
        ? { entityPprEntityScale: cfg.llm.entityPprEntityScale }
        : {}),
    };
    const hybridPlus =
      rerank || rewrite
        ? await evaluate(answerQueries, (q) => mgr.search("eval", q, 5, { embedding, hop: 0, ...featureOpts }))
        : null;
    // Graph comparison uses BM25 seeds (no embedding) so the target page is not
    // already retrieved as a direct vector hit; this isolates expansion quality.
    const relationK = 10;
    const ppr = await evaluate(
      relationQueries,
      (q) => mgr.search("eval", q, relationK, { embedding: null, hop: q.hop ?? 2, graphMode: "ppr", seedLimit: 1 }),
      relationK,
    );
    const bfs = await evaluate(
      relationQueries,
      (q) => mgr.search("eval", q, relationK, { embedding: null, hop: q.hop ?? 2, graphMode: "bfs", seedLimit: 1 }),
      relationK,
    );
    const entityPpr =
      entityEdgeCount > 0
        ? await evaluate(
            relationQueries,
            (q) =>
              mgr.search("eval", q, relationK, {
                embedding,
                hop: q.hop ?? 2,
                graphMode: "entity-ppr",
                seedLimit: 1,
                ...featureOpts,
                ...entityPprTuningOpts,
              }),
            relationK,
          )
        : null;

    const backend = mock
      ? "mock concept vectors (synthetic; pass --real with LLM_EMBEDDING_* for real results)"
      : `real endpoint ${realEmbedding?.baseUrl} (${realEmbedding?.model})`;

    console.log("=== wiki retrieval eval ===");
    console.log(`mode: ${useReal ? "real corpus + real embedding" : "synthetic corpus"}`);
    console.log(
      `corpus: ${evalSet.docs.length} pages, ${answerQueries.length} answer queries + ${relationQueries.length} relation queries (${evalPath})`,
    );
    console.log(`embedding: ${backend}`);
    console.log("");
    console.log(`baseline BM25 : recall@5=${pct(baseline.recall)}  MRR=${baseline.mrr.toFixed(3)}  ${latencyLine(baseline)}`);
    console.log(`hybrid (RRF)  : recall@5=${pct(hybrid.recall)}  MRR=${hybrid.mrr.toFixed(3)}  ${latencyLine(hybrid)}`);
    if (hybridPlus) {
      const label = [
        rerank ? (wantMockRerank ? "mock-rerank" : "rerank") : "",
        rewrite ? `rewrite(${rewrite.mode ?? "keywords"})` : "",
      ]
        .filter(Boolean)
        .join("+");
      console.log(
        `hybrid+${label}: recall@5=${pct(hybridPlus.recall)}  MRR=${hybridPlus.mrr.toFixed(3)}  ${latencyLine(hybridPlus)}`,
      );
      if (hybridPlus.misses.length !== hybrid.misses.length) {
        console.log(`  feature misses: ${hybridPlus.misses.length} vs hybrid ${hybrid.misses.length}`);
      }
    }
    console.log(
      `evidence      : ${hybrid.evidenceHits}/${answerQueries.length} recall hits carry source file + line range + quote`,
    );
    if (hybrid.evidenceExample) console.log(`example       : ${hybrid.evidenceExample}`);
    console.log("");
    console.log(`graph expansion (${relationQueries.length} relation queries, hop=2, BM25 top-1 seed):`);
    console.log(`  PPR  hop=2 : recall@${relationK}=${pct(ppr.recall)}  MRR=${ppr.mrr.toFixed(3)}  ${latencyLine(ppr)}`);
    console.log(`  BFS  hop=2 : recall@${relationK}=${pct(bfs.recall)}  MRR=${bfs.mrr.toFixed(3)}  ${latencyLine(bfs)}`);
    if (entityPpr) {
      console.log(
        `  entity-ppr : recall@${relationK}=${pct(entityPpr.recall)}  MRR=${entityPpr.mrr.toFixed(3)}  ${latencyLine(entityPpr)}  (${entityEdgeCount} entity edges)`,
      );
    }
    if (ppr.misses.length > 0) {
      console.log(`  PPR misses: ${ppr.misses.join("; ")}`);
    }
    console.log("");
    if (baseline.misses.length > 0) {
      console.log(`BM25 misses (${baseline.misses.length}):`);
      for (const miss of baseline.misses) console.log(`  - ${miss}`);
      console.log("");
    }
    const recovered = answerQueries.filter((q) => {
      const inBaseline = !baseline.misses.some((m) => m.startsWith(`${q.query} (`));
      const inHybrid = !hybrid.misses.some((m) => m.startsWith(`${q.query} (`));
      return !inBaseline && inHybrid;
    });
    console.log(`recovered by hybrid: ${recovered.length}`);
    for (const q of recovered) console.log(`  + ${q.query} → ${q.expected.join(",")}`);
    if (hybrid.misses.length > 0) {
      console.log(`\nhybrid misses (${hybrid.misses.length}):`);
      for (const miss of hybrid.misses) console.log(`  - ${miss}`);
    }
  } finally {
    mgr.remove("eval");
    await mock?.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : String(err));
  process.exit(1);
});