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
import type { SearchResponse } from "../src/engines/wiki/types.js";
import { embeddingFromLlmConfig, type EmbeddingConfig } from "../src/engines/wiki/embedding.js";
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

const MOCK_DIMS = 8;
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

function mockVector(text: string): number[] {
  const vec = new Array(MOCK_DIMS).fill(0);
  for (let i = 0; i < MOCK_CONCEPTS.length; i++) {
    if (MOCK_CONCEPTS[i].some((re) => re.test(text))) vec[i] = 1;
  }
  if (vec.every((v) => v === 0)) vec[MOCK_DIMS - 1] = 0.2;
  const norm = Math.sqrt(vec.reduce((a, v) => a + v * v, 0)) || 1;
  return vec.map((v) => v / norm);
}

async function startMockEmbeddingServer(): Promise<{ config: EmbeddingConfig; close: () => Promise<void> }> {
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
            data: inputs.map((text, index) => ({ index, embedding: mockVector(text) })),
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
    config: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "eval-mock-concepts", dimensions: MOCK_DIMS },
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
  for (const q of queries) {
    const res = await search(q.query);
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
  };
}

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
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

  const realEmbedding = embeddingFromLlmConfig(loadConfig().llm);
  if (useReal && !realEmbedding) {
    throw new Error(
      "Real-corpus eval requires LLM_EMBEDDING_BASE_URL/MODEL (and optional API_KEY); refusing to fall back to mock vectors.",
    );
  }
  const mock = !useReal && (!realEmbedding || useMock) ? await startMockEmbeddingServer() : null;
  const embedding = useReal ? realEmbedding : (mock?.config ?? realEmbedding);

  const root = mkdtempSync(join(tmpdir(), "wiki-eval-"));
  const dataDir = mkdtempSync(join(tmpdir(), "wiki-eval-data-"));
  const mgr = createWikiSourceManager(dataDir);
  try {
    mkdirSync(join(root, "raw", "sources"), { recursive: true });
    const docById = new Map(evalSet.docs.map((d) => [d.id, d]));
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
    }

    mgr.register({ name: "eval", path: root });
    await mgr.reindex("eval", embedding);

    // Retrieval quality is measured with hop=0 so graph expansion cannot mask it.
    const answerQueries = evalSet.queries.filter((q) => !q.hop);
    const relationQueries = evalSet.queries.filter((q) => (q.hop ?? 0) > 0);

    const baseline = await evaluate(answerQueries, (q) =>
      mgr.search("eval", q, 5, { embedding: null, hop: 0 }),
    );
    const hybrid = await evaluate(answerQueries, (q) =>
      mgr.search("eval", q, 5, { embedding, hop: 0 }),
    );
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
    console.log(`baseline BM25 : recall@5=${pct(baseline.recall)}  MRR=${baseline.mrr.toFixed(3)}`);
    console.log(`hybrid (RRF)  : recall@5=${pct(hybrid.recall)}  MRR=${hybrid.mrr.toFixed(3)}`);
    console.log(
      `evidence      : ${hybrid.evidenceHits}/${answerQueries.length} recall hits carry source file + line range + quote`,
    );
    if (hybrid.evidenceExample) console.log(`example       : ${hybrid.evidenceExample}`);
    console.log("");
    console.log(`graph expansion (${relationQueries.length} relation queries, hop=2, BM25 top-1 seed):`);
    console.log(`  PPR  hop=2 : recall@${relationK}=${pct(ppr.recall)}  MRR=${ppr.mrr.toFixed(3)}`);
    console.log(`  BFS  hop=2 : recall@${relationK}=${pct(bfs.recall)}  MRR=${bfs.mrr.toFixed(3)}`);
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