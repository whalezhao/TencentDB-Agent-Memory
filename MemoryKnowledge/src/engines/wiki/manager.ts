/**
 * Wiki Source Manager — 管理文档源的注册、扫描、索引、查询生命周期
 *
 * 摄取走 ingest-v2/ 引擎。
 *
 * 索引存储（设计 006）：BM25 全文检索、知识图谱、页元数据不再常驻内存，改存每个
 * wiki 私有的 `index.db`（SQLite：wiki_fts + page_meta + graph_edge）。写走独立事务连接
 * （重建三表），读走 LRU 连接池；内存与 wiki 总数解耦，根治 MiniSearch 全量常驻的 OOM。
 * 图谱小，查询时从 graph_edge 临时构建内存 graphology 实例做多跳 BFS（复用现有算法）。
 */

import { existsSync, lstatSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "fs";
import { join, basename, relative } from "path";
import { createRequire } from "node:module";
import Graph from "graphology";
import louvain from "graphology-communities-louvain";
import type DatabaseType from "better-sqlite3";
import pLimit, { type LimitFunction } from "p-limit";
import { LRUCache } from "lru-cache";
import type {
  WikiPage,
  WikiSourceConfig,
  WikiSourceState,
  WikiGraphStats,
  GraphNode,
  GraphEdge,
  CommunityInfo,
  SearchResult,
  SearchResponse,
  RelatedPage,
  ResultLink,
} from "./types.js";
import { graphMultiHopSearch, pprSearch, rerankPprWithQuery, type GraphSearchHit } from "./graph-search.js";
import {
  multiHopSearch,
  type MultiHopScoreWeights,
} from "./multihop.js";
import {
  buildEntityGraphEdges,
  addWeightedDirectedEdge,
  ensureEntityNode,
  collectEntityDepth1Pages,
  isEntityNodeId,
  entityPprSearch,
  fuseEntityPprRanked,
  fuseEntityVectorSeeds,
  matchEntityNodesByQuery,
  type EntityVectorSeedHit,
} from "./entity-graph.js";
import {
  collectEntityVectorInputs,
  entityVectorSignature,
  generateEntityVectors,
  rankEntityVectors,
  readEntityVectors,
  type EntityVectorsStatus,
} from "./entity-vectors.js";
import {
  buildRerankDocument,
  rerankFromLlmConfig,
  rerankHits,
  type RerankConfig,
} from "./rerank.js";
import {
  DEFAULT_REWRITE_BASE_WEIGHT,
  DEFAULT_REWRITE_KEYWORD_GATE_SCORE,
  DEFAULT_REWRITE_KEYWORD_WEIGHT,
  deterministicKeywords,
  expandQuery,
  rewriteFromLlmConfig,
  rewriteQuery,
  type KeywordsSource,
  type QueryRewriteConfig,
} from "./query-rewrite.js";
import {
  initIndexDb,
  getReadDb,
  withWriteDb,
  evictWikiDb,
  readSourceStates,
  recordSourceIngestResult,
  deleteSources,
  classifySources,
  sha256Bytes,
  sha256,
  readPageChunks,
  readAllChunkVectors,
  readEntityEdges,
  pruneIndexArtifacts,
  pruneEntityEdges,
  writeSourceChunks,
  writePageChunkLinks,
  writeChunkVectors,
  writeEntityEdges,
  readMeta,
  writeMeta,
  INDEX_SCHEMA_VERSION,
  type PageChunkRow,
  type SourceChunkRow,
  type PageChunkLinkRow,
  type ChunkVectorRow,
  type EntityEdgeRow,
  type SourceStatus,
} from "./index-db.js";
import {
  embedTexts,
  vectorToBlob,
  blobToVector,
  embeddingFromLlmConfig,
  type EmbeddingConfig,
} from "./embedding.js";
import {
  RRF_K,
  rrfFuseWeighted,
  vectorRankChunks,
  mapChunkHitsToPages,
  lexicalChunkScore,
  pickEvidence,
  chunkKey,
  type ChunkDoc,
  type SourceVectorDoc,
} from "./hybrid-search.js";
import { chunkTextWithLines } from "./ingest-v2/chunker.js";
import { extractSourceEntities, type IngestedChunk, type ChunkExtraction } from "./ingest-v2/index.js";
import type { LlmClient } from "./ingest-v2/llm.js";
import { createLogger } from "../../logger.js";
import { withSpan } from "../../telemetry.js";
import { getIngestConcurrency, type LlmConfig } from "../../config.js";
import { extractableExtensions, extOf } from "../../document-converter/format-registry.js";
import { toSourceText } from "../../document-converter/index.js";
import { slugify } from "./ingest-v2/slug.js";
import { DEFAULT_SCHEMA, DEFAULT_PURPOSE } from "./ingest-v2/template.js";

const require = createRequire(import.meta.url);

const log = createLogger("wiki-mgr");

// ── 内联 frontmatter/wikilink 解析（不依赖外部模块，确保可编译） ──

function extractFrontmatter(content: string): { title: string; type: string; sources: string[]; description: string } {
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
  const fm = fmMatch ? fmMatch[1] : "";
  const titleMatch = fm.match(/^title:\s*["']?(.+?)["']?\s*$/m);
  const typeMatch = fm.match(/^type:\s*["']?(.+?)["']?\s*$/m);
  const descMatch = fm.match(/^description:\s*["']?(.+?)["']?\s*$/m);
  const sources: string[] = [];
  const sourcesBlockMatch = fm.match(/^sources:\s*\n((?:\s+-\s+.+\n?)*)/m);
  if (sourcesBlockMatch) {
    for (const line of sourcesBlockMatch[1].split("\n")) {
      const itemMatch = line.match(/^\s+-\s+["']?(.+?)["']?\s*$/);
      if (itemMatch) sources.push(itemMatch[1]);
    }
  } else {
    const inlineMatch = fm.match(/^sources:\s*\[([^\]]*)\]/m);
    if (inlineMatch) {
      for (const item of inlineMatch[1].split(",")) {
        const trimmed = item.trim().replace(/^["']|["']$/g, "");
        if (trimmed) sources.push(trimmed);
      }
    }
  }
  let title = titleMatch ? titleMatch[1].trim() : "";
  if (!title) {
    const headingMatch = content.match(/^#\s+(.+)$/m);
    title = headingMatch ? headingMatch[1].trim() : "";
  }
  return {
    title,
    type: typeMatch ? typeMatch[1].trim().toLowerCase() : "other",
    sources,
    description: descMatch ? descMatch[1].trim() : "",
  };
}

function extractWikilinks(content: string): string[] {
  const links: string[] = [];
  const regex = /\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    links.push(match[1].trim());
  }
  return links;
}

// ── Manager Interface ──

export interface SearchOptions {
  /** Multi-hop expansion depth (PRD FR-3). 0 = pure text/hybrid retrieval. Range 0~5. */
  hop?: number;
  /** Per-hop score decay factor (0~1). */
  decay?: number;
  /** Minimum score threshold; nodes below this are dropped. */
  minScore?: number;
  /**
   * Optional embedding config. When present and chunk vectors exist, BM25 and
   * vector results are fused with RRF (k=60). Absent/failing → pure BM25,
   * exactly as before this feature.
   */
  embedding?: EmbeddingConfig | null;
  /**
   * Graph expansion algorithm when hop>0. Defaults to "entity-ppr", which now
   * runs query-focused multi-hop retrieval (top-seed local 1/2-hop expansion +
   * recognition-memory scoring) for hop<=2, with automatic fallback to the
   * legacy entity-PPR implementation on error/empty and via
   * `multihopEnabled: false`. "multihop" is an explicit alias for the new
   * path; "bfs" is the legacy decayed BFS; "ppr"/"ppr-pure" select the legacy
   * page graph explicitly.
   */
  graphMode?: "ppr" | "ppr-pure" | "bfs" | "entity-ppr" | "multihop";
  /** Experimental weighted RRF fusion for keyword/expansion lists (default false: safe append-only). */
  rewriteWeightedFusion?: boolean;
  /** Safe keyword gate (default true): first keyword top1 outside baseline top5 replaces rank 5. */
  rewriteKeywordTailReplace?: boolean;
  /** Keyword expansion source: deterministic (default) or llm. */
  keywordsSource?: "llm" | "deterministic";
  /** Query-level keyword fusion gate (default true): weighted RRF when baseline BM25 top1 score is low. */
  rewriteKeywordFusion?: boolean;
  /** Baseline BM25 top1 score threshold below which keyword fusion activates (default 11). */
  rewriteKeywordGateScore?: number;
  /** Original BM25 weight in keyword fusion RRF (default 2). */
  rewriteBaseWeight?: number;
  /** Per-keyword weight in keyword fusion RRF (default 1). */
  rewriteKeywordWeight?: number;
  /** Keep baseline BM25 top1 at index 0 after keyword fusion (default true). */
  rewriteProtectTop1?: boolean;
  /** Fuse keyword-expanded BM25 hits into the hybrid RRF ranking (default true). */
  hybridKeywordsFusion?: boolean;
  /** Weight of each keyword-expanded BM25 list in hybrid RRF (default 0.5). */
  hybridKeywordsWeight?: number;
  /** Merge keyword-expanded BM25 top10 candidates into the hybrid rerank pool (default false). */
  hybridKeywordsCandidates?: boolean;
  /** entity-ppr tuning overrides (default: seedWeight .8, seedDecay .12, seedTopK 8, structuralFilter false, depth1Boost false, pageSeedWeight 1.0). */
  entityPprSeedWeight?: number;
  /** Weight of embedding-based entity/triple seeds (default 0 = off). */
  entityPprVectorSeedWeight?: number;
  /** Multiplier for hop=0 page seed scores before entity-ppr output fusion (default 0.12). */
  entityPprSeedDecay?: number;
  /** Minimum hop=0 decay for entity-ppr seed scores; effective decay = max(SEED_DECAY, SEED_FLOOR) (default 0). */
  entityPprSeedFloor?: number;
  /** Multiplier applied to page-PPR hit scores before entity-ppr fusion (default 1). */
  entityPprPageScale?: number;
  /** Multiplier applied to entity-PPR hit scores before entity-ppr fusion (default 1). */
  entityPprEntityScale?: number;
  entityPprSeedTopK?: number;
  entityPprStructuralFilter?: boolean;
  entityPprDepth1Boost?: boolean;
  entityPprPageSeedWeight?: number;
  /** Use pre-hybrid BM25 page seeds for entity-ppr graph expansion (default true). */
  entityPprBm25Seeds?: boolean;
  /** Re-rank the post-fusion entity-ppr candidate pool with the configured reranker (default false). */
  entityPprRerank?: boolean;
  /** Candidate pool size for entity-ppr rerank (default 20). */
  entityPprRerankCandidates?: number;
  /**
   * Query-focused local multi-hop retrieval (LightRAG/HippoRAG-style) for
   * `entity-ppr`/`multihop` modes. Default true for hop<=2; set false to use
   * the legacy entity-PPR implementation. Legacy tuning overrides also keep
   * the legacy implementation for backwards compatibility.
   */
  multihopEnabled?: boolean;
  /** Number of top BM25 seeds expanded in multi-hop mode (default 20). */
  multihopSeedK?: number;
  /** Filter structural/source/mirror pages from multi-hop candidates (default true). */
  multihopStructuralFilter?: boolean;
  /** Optional weight overrides for diagnostics/tests (defaults tuned offline). */
  multihopWeights?: Partial<MultiHopScoreWeights>;
  /** Resolved LLM profile (answer/rewrite chat + rerank binding overrides). */
  llm?: LlmConfig | null;
  /** Optional test/eval injection overrides (take precedence over llm). */
  rerank?: RerankConfig | null;
  rewrite?: QueryRewriteConfig | null;
  /**
   * Diagnostic/eval only: cap the BM25/vector seed set before graph expansion.
   * Default = full seed pool. Relation-query eval uses 1 to isolate reachability
   * from the many direct BM25 hits.
   */
  seedLimit?: number;
  /** Include per-stage timings in the response (eval/benchmark only). */
  debugTimings?: boolean;
}

/** ingest 进度回调载荷（KS → Panel）。 */
export interface IngestProgress {
  phase: "extracting" | "merging" | "indexing";
  total: number;
  completed: number;
  failed: number;
  skipped: number;
  percent: number;
}

export type ProgressFn = (progress: IngestProgress) => void;

/** extracting 同阶段节流间隔；阶段切换（merging/indexing）始终立即上报。 */
export const PROGRESS_THROTTLE_MS = 500;

/**
 * 节流 onProgress：阶段切换立即发；同阶段仅在 percent 上升且距上次 ≥ minIntervalMs
 * （或已到 extracting 末段 percent≥90）时发送，避免多源并发打爆 Panel。
 */
export function createThrottledProgressFn(
  onProgress: ProgressFn | undefined,
  minIntervalMs: number = PROGRESS_THROTTLE_MS,
): ProgressFn | undefined {
  if (!onProgress) return undefined;
  let lastPhase: IngestProgress["phase"] | undefined;
  let lastPercent = -1;
  let lastEmitAt = 0;
  return (p) => {
    const now = Date.now();
    const phaseChanged = p.phase !== lastPhase;
    if (!phaseChanged) {
      if (p.percent <= lastPercent) return;
      const nearExtractEnd = p.phase === "extracting" && p.percent >= 90;
      if (!nearExtractEnd && now - lastEmitAt < minIntervalMs) return;
    }
    lastPhase = p.phase;
    lastPercent = p.percent;
    lastEmitAt = now;
    onProgress(p);
  };
}

export interface IngestExecOptions {
  onProgress?: ProgressFn;
  globalLlmLimit?: LimitFunction;
  /** Optional embedding config for chunk vectors (absent/failing → BM25 only). */
  embedding?: EmbeddingConfig | null;
  /** Test-only injected LLM client (bypasses llmConfig/createLlmClient). */
  llm?: LlmClient;
}

export interface EvidenceBackfillResult {
  /** True when reindex actually ran (chunks/vectors were missing). */
  backfilled: boolean;
  pages: number;
  chunks: number;
  vectors: number;
  reason?: "no-sources" | "already-present" | "error";
}

export interface WikiSourceManager {
  register(config: WikiSourceConfig): WikiSourceState;
  sync(name: string): WikiSourceState;
  get(name: string): WikiSourceState | undefined;
  list(): WikiSourceState[];
  remove(name: string): void;
  search(name: string, query: string, limit?: number, options?: SearchOptions): Promise<SearchResponse>;
  /** Rebuild page_meta/BM25/graph + evidence chunks from disk, without calling the LLM. */
  reindex(name: string, embedding?: EmbeddingConfig | null): Promise<WikiGraphStats>;
  /**
   * Backfill evidence for an existing wiki when page_chunk is empty (upgrade /
   * legacy index.db), or vectors are missing while embedding is configured.
   * Reuses reindex/collectChunksFromDisk; never calls the LLM.
   */
  ensureEvidence(name: string, embedding?: EmbeddingConfig | null): Promise<EvidenceBackfillResult>;
  graph(name: string): {
    nodes: GraphNode[];
    edges: GraphEdge[];
    communities: CommunityInfo[];
    stats?: WikiGraphStats;
  };
  readPage(name: string, relPath: string): string | null;
  getPages(name: string): WikiPage[];
  init(config: WikiSourceConfig): WikiSourceState;
  ingest(name: string, llmConfig: any, opts?: IngestExecOptions): Promise<any[]>;
  /** Idempotently backfill synthetic entity edges from raw sources without touching pages/raw/graph_edge. */
  backfillEntityGraph(
    name: string,
    llmConfig: any,
    opts?: {
      force?: boolean;
      llm?: LlmClient;
      onProgress?: ProgressFn;
      timeoutMs?: number;
      embedding?: EmbeddingConfig | null;
    },
  ): Promise<BackfillEntityResult>;
  /** True when an ingest or entity backfill is running for this wiki. */
  isOperationBusy(name: string): boolean;
  /** Which operation currently holds the per-wiki lock, or null when idle. */
  getActiveOperation(name: string): "ingest" | "backfill" | null;
}

export class WikiOperationBusyError extends Error {
  constructor(
    public readonly operation: "ingest" | "backfill",
    public readonly activeOperation?: "ingest" | "backfill",
  ) {
    super(`wiki ${operation} busy: ${activeOperation ?? "operation"} already in progress`);
    this.name = "WikiOperationBusyError";
  }
}

export const MAX_BACKFILL_TIMEOUT_MS = 600_000;

export interface BackfillEntityResult {
  totalSources: number;
  processedSources: number;
  skippedSources: number;
  failedSources: Array<{ source: string; error: string }>;
  edgesWritten: number;
  /** Entity/triple vector sidecar outcome (skipped on unchanged signature, or error/reason). */
  entityVectors: EntityVectorsStatus;
}

/** 图谱中不参与建边/展示的页类型（如内部 query 页）。 */
const HIDDEN_TYPES = new Set(["query"]);

/** 结构性文件（wiki 根目录固定页），不算内容孤页。 */
const STRUCTURAL_IDS = new Set(["index", "schema", "purpose", "log", "overview"]);

/** Entity-ppr only: structural/generic pages are dropped from ranked results. */
function isEntityPprStructuralPage(meta: PageMeta | undefined): boolean {
  if (!meta) return false;
  const type = (meta.type ?? "").trim().toLowerCase();
  if (STRUCTURAL_IDS.has(type)) return true;
  const id = (meta.id ?? "").replace(/\\/g, "/").toLowerCase();
  if (STRUCTURAL_IDS.has(id)) return true;
  const idSlug = id.split("/").pop() ?? "";
  if (STRUCTURAL_IDS.has(idSlug)) return true;
  const rel = (meta.relPath ?? "")
    .replace(/\\/g, "/")
    .replace(/^wiki\//i, "")
    .replace(/\.md$/i, "")
    .toLowerCase();
  if (STRUCTURAL_IDS.has(rel)) return true;
  return STRUCTURAL_IDS.has(rel.split("/").pop() ?? "");
}

// ── 图谱缓存结构（读时从 index.db 的 graph_edge 临时构建） ──

export interface PageGraph {
  /** Public view (filtered, with linkCount/community). */
  view: { nodes: GraphNode[]; edges: GraphEdge[]; communities: CommunityInfo[] };
  /** graphology instance — undirected, no multi-edges. Used for multi-hop BFS. */
  graph: Graph;
  /**
   * Directed weighted graph (wikilinks + typed entity edges) used by PPR.
   * Node set is the same visible page set; unresolved entity nodes are omitted.
   */
  digraph: Graph;
  /**
   * Expanded graph (visible pages + synthetic `entity:` nodes) used by
   * entity-level PPR. Synthetic nodes never appear in the public view.
   */
  entityDigraph: Graph;
  /** Per-page directed wikilink adjacency (id -> outgoing target ids). */
  outAdj: Map<string, Set<string>>;
  /** Per-page reverse adjacency (id -> ids whose page links into this one). */
  inAdj: Map<string, Set<string>>;
  /** Degree (= linkCount in nodes view). */
  degree: Map<string, number>;
}

/** 页元数据（读模型；正文不在库，snippet 为写入时预生成的静态摘要）。 */
interface PageMeta {
  id: string;
  title: string;
  type: string;
  relPath: string;
  snippet: string;
}

/**
 * 解析页间 wikilink，产出有向边（source → target）用于写入 graph_edge。
 * 只在 visible（非 hidden 类型）页之间建边，过滤自环与无法解析的坏链接，(source,target) 去重。
 *
 * 同时统计坏链（解析不到目标的 wikilink 次数）与孤页（无任何有效边的内容页），
 * 供 ingest/sync 上报图质量 —— 此前坏链被静默丢弃，无处发现。
 */
export function resolveEdges(pages: WikiPage[]): {
  edges: Array<{ source: string; target: string }>;
  brokenLinks: number;
  orphanPages: number;
} {
  const visible = pages.filter((p) => !HIDDEN_TYPES.has(p.type));
  const edges: Array<{ source: string; target: string }> = [];
  if (visible.length === 0) return { edges, brokenLinks: 0, orphanPages: 0 };

  const nodeIds = new Set(visible.map((p) => p.id));
  // title 的 slug → page id 映射：支持 wikilink 以页面标题（而非文件名）引用。
  const titleSlugToId = new Map<string, string>();
  for (const p of visible) {
    const ts = slugify(p.title);
    if (ts && !titleSlugToId.has(ts)) titleSlugToId.set(ts, p.id);
  }

  let brokenLinks = 0;
  const connected = new Set<string>();
  const seen = new Set<string>();
  for (const page of visible) {
    for (const targetRaw of page.links) {
      const targetId = resolveTarget(targetRaw, nodeIds, titleSlugToId);
      if (!targetId) {
        brokenLinks++;
        continue;
      }
      if (targetId === page.id) continue;
      connected.add(page.id);
      connected.add(targetId);
      const key = `${page.id}\u0000${targetId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ source: page.id, target: targetId });
    }
  }

  const orphanPages = visible.filter(
    (p) => !STRUCTURAL_IDS.has(p.id) && !connected.has(p.id),
  ).length;
  return { edges, brokenLinks, orphanPages };
}

/**
 * 从 page_meta + graph_edge 构建内存 PageGraph（读路径）。
 * 节点 = 非 hidden 类型的页；边 = graph_edge 有向边，公共 view 无向去重。
 */
function buildPageGraphFromDb(
  metaById: Map<string, PageMeta>,
  edgeRows: Array<{ source_id: string; target_id: string }>,
  entityEdges: EntityEdgeRow[] = [],
): PageGraph {
  const graph = new Graph({ multi: false, type: "undirected" });
  const digraph = new Graph({ multi: false, type: "directed" });
  const entityDigraph = new Graph({ multi: false, type: "directed" });
  const outAdj = new Map<string, Set<string>>();
  const inAdj = new Map<string, Set<string>>();
  const degree = new Map<string, number>();

  const visible: PageMeta[] = [];
  for (const m of metaById.values()) {
    if (!HIDDEN_TYPES.has(m.type)) visible.push(m);
  }

  for (const m of visible) {
    outAdj.set(m.id, new Set());
    inAdj.set(m.id, new Set());
    degree.set(m.id, 0);
    graph.addNode(m.id, { label: m.title, type: m.type, path: m.relPath });
    digraph.addNode(m.id, { label: m.title, type: m.type, path: m.relPath });
    entityDigraph.addNode(m.id, { label: m.title, type: m.type, path: m.relPath });
  }

  const seenEdges = new Set<string>();
  const edges: GraphEdge[] = [];
  for (const { source_id: s, target_id: t } of edgeRows) {
    // 端点必须都是 visible 节点（写库时已保证；读侧防御坏数据）。
    if (!outAdj.has(s) || !inAdj.has(t)) continue;
    outAdj.get(s)!.add(t);
    inAdj.get(t)!.add(s);
    const key = [s, t].sort().join(":::");
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    edges.push({ source: s, target: t, weight: 1 });
    if (!graph.hasEdge(s, t)) graph.addEdge(s, t, { weight: 1 });
    if (digraph.hasNode(s) && digraph.hasNode(t) && !digraph.hasEdge(s, t)) {
      digraph.addEdge(s, t, { weight: 1, kind: "wikilink" });
    }
    if (entityDigraph.hasNode(s) && entityDigraph.hasNode(t) && !entityDigraph.hasEdge(s, t)) {
      entityDigraph.addEdge(s, t, { weight: 1, kind: "wikilink" });
    }
    degree.set(s, (degree.get(s) ?? 0) + 1);
    degree.set(t, (degree.get(t) ?? 0) + 1);
  }

  // Typed entity edges (phase 2). Page→page edges feed the legacy page PPR;
  // edges touching synthetic `entity:` nodes feed entity-level PPR only. They
  // stay internal and never alter the public /v3/wiki/graph view contract.
  for (const e of entityEdges) {
    if (!e.source_id || !e.target_id || e.source_id === e.target_id) continue;
    const w = Number.isFinite(e.weight) && e.weight > 0 ? e.weight : 1;
    const sourcePage = digraph.hasNode(e.source_id);
    const targetPage = digraph.hasNode(e.target_id);
    const sourceOk = sourcePage || isEntityNodeId(e.source_id);
    const targetOk = targetPage || isEntityNodeId(e.target_id);
    if (!sourceOk || !targetOk) continue;
    if (sourcePage && targetPage) {
      addWeightedDirectedEdge(digraph, e.source_id, e.target_id, w, e.kind);
    }
    if (!sourcePage) ensureEntityNode(entityDigraph, e.source_id);
    if (!targetPage) {
      // Mention edges carry the entity display name in `label`; relation edges
      // carry the relation label, so fall back to the slug id as display name.
      ensureEntityNode(entityDigraph, e.target_id, e.kind === "mention" ? e.label : undefined);
    }
    addWeightedDirectedEdge(entityDigraph, e.source_id, e.target_id, w, e.kind);
  }

  const nodes: GraphNode[] = visible.map((m) => ({
    id: m.id,
    label: m.title,
    type: m.type,
    path: m.relPath,
    linkCount: degree.get(m.id) ?? 0,
    community: 0,
  }));

  return { view: { nodes, edges, communities: [] }, graph, digraph, entityDigraph, outAdj, inAdj, degree };
}

/** 固定种子的伪随机数生成器（mulberry32）。 */
function seededRandom(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Louvain 社区检测，填充节点 community 与 communities 列表（PRD FR-4）。
 *
 * 只在 graph() 视图上计算：search 不需要社区，避免每次检索都为全图跑一遍。
 * 固定 rng 种子：同一张图每次返回相同的社区编号，Panel 颜色不闪。
 */
function populateCommunities(pg: PageGraph): void {
  const { nodes, edges } = pg.view;
  if (nodes.length === 0) return;

  const membership = louvain(pg.graph, { rng: seededRandom(42) });
  const members = new Map<number, string[]>();
  for (const node of nodes) {
    const id = membership[node.id] ?? 0;
    node.community = id;
    const list = members.get(id);
    if (list) list.push(node.id);
    else members.set(id, [node.id]);
  }

  const communities: CommunityInfo[] = [];
  for (const [id, ids] of members) {
    const idSet = new Set(ids);
    const internal = edges.filter((e) => idSet.has(e.source) && idSet.has(e.target)).length;
    const possible = (ids.length * (ids.length - 1)) / 2;
    const topNodes = [...ids]
      .sort((a, b) => (pg.degree.get(b) ?? 0) - (pg.degree.get(a) ?? 0))
      .slice(0, 5);
    communities.push({
      id,
      nodeCount: ids.length,
      cohesion: possible > 0 ? Math.round((internal / possible) * 1000) / 1000 : 0,
      topNodes,
    });
  }
  communities.sort((a, b) => b.nodeCount - a.nodeCount || a.id - b.id);
  pg.view.communities = communities;
}

function resolveTarget(
  raw: string,
  nodeIds: Set<string>,
  titleSlugToId: Map<string, string>,
): string | null {
  if (nodeIds.has(raw)) return raw;

  // wikilink 目标可能是各种花式写法（带 .md 后缀、带斜杠路径、中英混合、大小写不一）。
  // 统一用与文件名同源的 slugify 归一后比对 page id 的 basename（单一事实源，
  // 避免在此重复造一套归一逻辑）。slugify 把 `/`、空格、标点都当段边界，
  // 故 "/v3/wiki/create 接口" 与 "v3-wiki-create-接口" 归一后一致。
  const target = slugify(raw.replace(/\.md$/i, ""));
  if (!target) return null;

  const rawLower = raw.toLowerCase();
  for (const id of nodeIds) {
    if (id.toLowerCase() === rawLower) return id;
    const idBasename = id.split("/").pop() ?? id;
    if (slugify(idBasename) === target) return id;
  }
  // 回退：按页面标题的 slug 命中（wikilink 用页面标题而非文件名引用时）。
  const byTitle = titleSlugToId.get(target);
  if (byTitle) return byTitle;
  return null;
}

// ── Search Engine (SQLite FTS5) ──

const STOP_WORDS = new Set([
  "的", "是", "了", "什么", "在", "有", "和", "与", "对", "从",
  "the", "is", "a", "an", "what", "how", "are", "was", "were",
  "do", "does", "did", "be", "been", "being", "have", "has", "had",
  "it", "its", "in", "on", "at", "to", "for", "of", "with", "by",
  "this", "that", "these", "those",
]);

const SNIPPET_CONTEXT = 80;

/**
 * 预生成页摘要（写入 page_meta.snippet）：优先 frontmatter description，
 * 否则取正文（去 frontmatter/标题）前 SNIPPET_CONTEXT 个字符。
 * 正文不入库，检索时直接返回该静态摘要（消费者主要是 AI，无需按 query 动态高亮）。
 */
function makeSnippet(page: WikiPage): string {
  if (page.description) return page.description;
  const body = page.content
    .replace(/^---\n[\s\S]*?\n---\n?/, "")
    .replace(/^#+\s+.*$/gm, "")
    .trim();
  return [...body].slice(0, SNIPPET_CONTEXT).join("").replace(/\n/g, " ").trim();
}

interface JiebaInstance {
  cutForSearch(text: string, hmm: boolean): string[];
}

let jieba: JiebaInstance | null | undefined; // undefined = 尚未尝试加载

/** 懒加载 jieba（与 MemoryCore 同一分词方案）；不可用时返回 null，永久降级到 bigram。 */
function getJieba(): JiebaInstance | null {
  if (jieba !== undefined) return jieba;
  try {
    const { Jieba } = require("@node-rs/jieba");
    const { dict } = require("@node-rs/jieba/dict");
    jieba = Jieba.withDict(dict) as JiebaInstance;
  } catch {
    jieba = null;
  }
  return jieba;
}

/** 无 jieba 时的降级分词：bigram + 完整词。 */
function cjkBigrams(text: string): string[] {
  const chars = [...text];
  const out: string[] = [];
  for (let i = 0; i < chars.length - 1; i++) out.push(chars[i] + chars[i + 1]);
  out.push(text);
  return out;
}

/**
 * 分词器：中英文混合处理。
 * - 英文：按空格/标点切分，保留完整单词，过滤 stop words
 * - 中文：jieba `cutForSearch`（搜索模式，输出完整词 + 子词，与 MemoryCore 一致）；
 *   依赖缺失时回落 bigram，保证功能可用
 *
 * 导出供 FTS5 预分词复用（006）与 bm25 评测：写入 FTS5 时把 content/title
 * 经此函数分词后以空格拼接存入，查询时对 query 用同一分词，保证中文逻辑一致。
 */
export function tokenize(text: string): string[] {
  const rawTokens = text
    .toLowerCase()
    .split(/[\s,，。！？、；：""''（）()\-_/\\·~～…\[\]【】{}《》<>]+/)
    .filter((t) => t.length > 0);

  const jieba = getJieba();
  const result: string[] = [];
  for (const token of rawTokens) {
    if (!/[\u4e00-\u9fff\u3400-\u4dbf]/.test(token)) {
      // 纯英文/数字：保留完整 token
      if (!STOP_WORDS.has(token)) result.push(token);
      continue;
    }
    // 含中文（也覆盖 "l0录入" 这类混合 token）：交给 jieba 统一切分。
    const parts = jieba
      ? jieba.cutForSearch(token, true)
      : token
          .split(/(?<=[a-z0-9])(?=[\u4e00-\u9fff])|(?<=[\u4e00-\u9fff])(?=[a-z0-9])/)
          .flatMap((part) => (/[\u4e00-\u9fff]/.test(part) && part.length > 1 ? cjkBigrams(part) : [part]));
    for (const part of parts) {
      const t = part.trim();
      if (t && /[\p{L}\p{N}]/u.test(t) && !STOP_WORDS.has(t)) result.push(t);
    }
  }
  return result;
}

/**
 * FTS5 检索：query → tokenize → 每 token 加 `*` 前缀 → OR 连接 → MATCH。
 * bm25() 越负越相关，取负转成"越大越相关"的正分，供图扩展的 decay/minScore 使用。
 * title_tok 权重 5.0、content_tok 1.0（对齐原 MiniSearch boost title×5）。
 */
function ftsSearch(db: DatabaseType.Database, query: string, limit: number): Array<{ id: string; score: number }> {
  const toks = tokenize(query);
  if (toks.length === 0) return [];
  const expr = toks.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" OR ");
  const rows = db
    .prepare(
      "SELECT page_id, bm25(wiki_fts, 5.0, 1.0) AS score FROM wiki_fts WHERE wiki_fts MATCH ? ORDER BY score LIMIT ?",
    )
    .all(expr, Math.max(limit * 2, 80)) as Array<{ page_id: string; score: number }>;
  return rows.map((r) => ({ id: r.page_id, score: -r.score }));
}

/**
 * BM25-only title/entity rerank. Hybrid fusion already has an independent title
 * RRF vote, so this is applied only on the pure-BM25 path to avoid double
 * counting. Tuned on the 246 wiki: MRR 0.718→0.808 with no recall loss.
 */
function rerankBm25ByTitle(
  db: DatabaseType.Database,
  rows: Array<{ id: string; score: number }>,
  tokens: string[],
): Array<{ id: string; score: number }> {
  const unique = [...new Set(tokens)].filter((t) => t.length >= 4);
  if (unique.length === 0) return rows;
  const metaStmt = db.prepare("SELECT title FROM page_meta WHERE page_id = ?");
  return rows
    .map((r) => {
      const title = (metaStmt.get(r.id) as { title?: string } | undefined)?.title ?? "";
      const lower = title.toLowerCase();
      let bonus = 0;
      for (const token of unique) if (lower.includes(token.toLowerCase())) bonus += token.length;
      return { id: r.id, score: r.score + 0.1 * bonus };
    })
    .sort((a, b) => b.score - a.score);
}

/** Derived artifacts computed outside the write transaction (embedding is async). */
interface WriteIndexOptions {
  /** Unique source chunks for sources re-extracted in this run. */
  sourceChunks?: SourceChunkRow[];
  /** Page → source chunk links (no chunk text duplication). */
  links?: PageChunkLinkRow[];
  /** One vector per source chunk (empty when embedding is unavailable). */
  vectors?: ChunkVectorRow[];
  /** Typed entity edges for sources re-extracted in this run. */
  entityEdges?: EntityEdgeRow[];
  /** Sources whose old chunk/vector/edge rows must be dropped before insert. */
  invalidateSources?: string[];
  /** Current source files under raw/sources (to prune deleted sources). */
  sourceFiles?: string[];
  /** Fingerprint persisted in meta for startup "verify without rewrite". */
  buildSignature?: string;
  /** Embedding model used to build chunk vectors (to detect model drift). */
  embeddingModel?: string;
  /** Drop all source_chunk/page_chunk_link/chunk_vec first, keeping entity edges. */
  rebuildChunks?: boolean;
}

/** 事务内重建索引表 + 增量维护证据/向量/类型化边。由 withWriteDb 调用。 */
function writeIndex(
  db: DatabaseType.Database,
  pages: WikiPage[],
  opts: WriteIndexOptions = {},
): WikiGraphStats {
  db.prepare("DELETE FROM wiki_fts").run();
  db.prepare("DELETE FROM page_meta").run();
  db.prepare("DELETE FROM graph_edge").run();

  const insFts = db.prepare("INSERT INTO wiki_fts(page_id, title_tok, content_tok) VALUES (?,?,?)");
  const insMeta = db.prepare(
    "INSERT INTO page_meta(page_id, title, type, rel_path, snippet) VALUES (?,?,?,?,?)",
  );
  const insEdge = db.prepare("INSERT OR IGNORE INTO graph_edge(source_id, target_id) VALUES (?,?)");

  for (const p of pages) {
    // wiki_fts + page_meta 收录所有页（含 hidden 类型，供检索）。
    insFts.run(p.id, tokenize(p.title).join(" "), tokenize(p.content).join(" "));
    insMeta.run(p.id, p.title, p.type, p.relPath, makeSnippet(p));
  }
  // graph_edge 只在 visible 页间。
  const { edges, brokenLinks, orphanPages } = resolveEdges(pages);
  for (const e of edges) insEdge.run(e.source, e.target);

  // Incremental derived-data maintenance: unchanged sources keep their chunks,
  // vectors and typed edges (phase 3); changed/deleted sources are replaced.
  if (opts.rebuildChunks) {
    db.prepare("DELETE FROM page_chunk_link").run();
    db.prepare("DELETE FROM source_chunk").run();
    db.prepare("DELETE FROM chunk_vec").run();
  }
  const pageIds = new Set(pages.map((p) => p.id));
  pruneIndexArtifacts(db, {
    pageIds,
    sourceFiles: new Set(opts.sourceFiles ?? []),
    invalidateSources: new Set(opts.invalidateSources ?? []),
  });
  if (opts.sourceChunks && opts.sourceChunks.length > 0) {
    writeSourceChunks(db, opts.sourceChunks);
  }
  if (opts.links && opts.links.length > 0) {
    // Guard: only keep links for pages that still exist after merge/reindex.
    writePageChunkLinks(db, opts.links.filter((l) => pageIds.has(l.page_id)));
  }
  if (opts.vectors && opts.vectors.length > 0) {
    writeChunkVectors(db, opts.vectors);
  }
  if (opts.entityEdges && opts.entityEdges.length > 0) {
    writeEntityEdges(
      db,
      opts.entityEdges.filter(
        (e) =>
          (pageIds.has(e.source_id) || isEntityNodeId(e.source_id)) &&
          (pageIds.has(e.target_id) || isEntityNodeId(e.target_id)),
      ),
    );
  }
  if (opts.buildSignature) writeMeta(db, "build_signature", opts.buildSignature);
  if (opts.embeddingModel !== undefined) writeMeta(db, "embedding_model", opts.embeddingModel);

  return { pages: pages.length, edges: edges.length, brokenLinks, orphanPages };
}

/** Page metadata only (used as a degraded path when graph loading fails). */
function loadMetaById(db: DatabaseType.Database): Map<string, PageMeta> {
  const metaRows = db
    .prepare("SELECT page_id, title, type, rel_path, snippet FROM page_meta ORDER BY page_id")
    .all() as Array<{ page_id: string; title: string | null; type: string | null; rel_path: string | null; snippet: string | null }>;
  const metaById = new Map<string, PageMeta>();
  for (const r of metaRows) {
    metaById.set(r.page_id, {
      id: r.page_id,
      title: r.title ?? "",
      type: r.type ?? "other",
      relPath: r.rel_path ?? "",
      snippet: r.snippet ?? "",
    });
  }
  return metaById;
}

/** Empty graph used when index graph data is corrupt/unreadable. */
function emptyPageGraph(): PageGraph {
  return {
    view: { nodes: [], edges: [], communities: [] },
    graph: new Graph({ multi: false, type: "undirected" }),
    digraph: new Graph({ multi: false, type: "directed" }),
    entityDigraph: new Graph({ multi: false, type: "directed" }),
    outAdj: new Map(),
    inAdj: new Map(),
    degree: new Map(),
  };
}

/** 从读连接加载读模型：页元数据表 + 图（graph_edge + entity_edge 构建的内存图）。 */
function loadReadModel(db: DatabaseType.Database): { pg: PageGraph; metaById: Map<string, PageMeta> } {
  const metaById = loadMetaById(db);
  const edgeRows = db.prepare("SELECT source_id, target_id FROM graph_edge").all() as Array<{
    source_id: string;
    target_id: string;
  }>;
  let entityEdges: EntityEdgeRow[] = [];
  try {
    entityEdges = readEntityEdges(db);
  } catch {
    /* older index.db without entity_edge: treat as none */
  }
  const pg = buildPageGraphFromDb(metaById, edgeRows, entityEdges);
  return { pg, metaById };
}

// ── Search Constants & Helpers ──

const HOP_LIMIT = 5;
const DEFAULT_LIMIT = 20;
const DEFAULT_HOP = 0;
const DEFAULT_DECAY = 0.5;
const DEFAULT_MIN_SCORE = 0.1;
const RELATED_CAP = 10;
const EXPANSION_CAP = 200;
/** RRF weight for BM25 vs vector; lexical strong hits must not be displaced by noisy vector lists. */
const BM25_RRF_WEIGHT = 2;

/**
 * Build the `related` field for one result page (PRD FR-1).
 *
 * Out-link (this → other), in-link (other → this), or both. Same neighbour
 * keeps a single entry. Sort by neighbour degree descending, cap at RELATED_CAP.
 */
function buildRelated(
  pageId: string,
  pg: PageGraph,
  metaById: Map<string, PageMeta>,
): RelatedPage[] {
  const out = pg.outAdj.get(pageId) ?? new Set<string>();
  const inn = pg.inAdj.get(pageId) ?? new Set<string>();
  const all = new Set<string>([...out, ...inn]);
  const items: RelatedPage[] = [];
  for (const nbId of all) {
    const nbMeta = metaById.get(nbId);
    if (!nbMeta) continue;
    const isOut = out.has(nbId);
    const isIn = inn.has(nbId);
    const direction: RelatedPage["direction"] = isOut && isIn ? "both" : isOut ? "out" : "in";
    items.push({ title: nbMeta.title, path: nbMeta.relPath, type: nbMeta.type, direction });
  }
  items.sort((a, b) => {
    const da = pg.degree.get(idFromPath(a.path)) ?? 0;
    const db = pg.degree.get(idFromPath(b.path)) ?? 0;
    return db - da;
  });
  return items.slice(0, RELATED_CAP);
}

function idFromPath(relPath: string): string {
  return relPath.replace(/^wiki\//, "").replace(/\.md$/, "");
}

function clamp(n: number, lo: number, hi: number): number {
  if (Number.isNaN(n)) return lo;
  return Math.min(Math.max(n, lo), hi);
}

/**
 * Build inter-result wikilink edges (PRD FR-2).
 *
 * Only edges where both endpoints are in `resultIds`. Undirected dedup
 * via sorted-pair key. Self-loops were already excluded at graph-build time.
 */
function buildResultLinks(resultIds: string[], pg: PageGraph, metaById: Map<string, PageMeta>): ResultLink[] {
  const inResults = new Set(resultIds);
  const seen = new Set<string>();
  const links: ResultLink[] = [];
  for (const id of resultIds) {
    const meta = metaById.get(id);
    if (!meta) continue;
    const out = pg.outAdj.get(id) ?? new Set<string>();
    for (const target of out) {
      if (!inResults.has(target)) continue;
      const key = [id, target].sort().join(":::");
      if (seen.has(key)) continue;
      seen.add(key);
      const targetMeta = metaById.get(target);
      links.push({
        source: meta.relPath,
        target: targetMeta ? targetMeta.relPath : target,
        weight: 1,
      });
    }
  }
  return links;
}

// ── 初始化模板 ──

function initWikiProject(projectPath: string): void {
  const dirs = ["raw/sources", "wiki/entities", "wiki/concepts", "wiki/sources", "wiki/comparisons", "wiki/synthesis", ".llm-wiki"];
  for (const dir of dirs) mkdirSync(join(projectPath, dir), { recursive: true });
  const defaultFiles: [string, string][] = [
    ["wiki/schema.md", `---\ntype: schema\ntitle: Wiki Schema\n---\n\n${DEFAULT_SCHEMA}\n`],
    ["wiki/purpose.md", `---\ntype: purpose\ntitle: Wiki Purpose\n---\n\n${DEFAULT_PURPOSE}\n`],
    ["wiki/index.md", "---\ntype: index\ntitle: Index\n---\n\n# Index\n\n## Entities\n\n## Concepts\n\n## Sources\n"],
  ];
  for (const [rel, content] of defaultFiles) {
    const full = join(projectPath, rel);
    if (!existsSync(full)) writeFileSync(full, content, "utf-8");
  }
}

// ── Ingest（ingest-v2；增量抽取见设计 003） ──

/** 单源抽取结果（用于事务内登记 source.status）。 */
interface ProcessedSource {
  filename: string;
  sha256: string;
  size: number;
  ok: boolean;
  error: string | null;
}

interface IngestOutcome {
  /** 兼容旧返回：每个被抽取源的 {source, filesWritten, error}。 */
  results: any[];
  /** 本次尝试抽取的源结果（登记 source 状态用）。 */
  processed: ProcessedSource[];
  /** 表中有但磁盘已无 → 待删 source 行。 */
  deletedSources: string[];
  /** Evidence chunks for sources re-extracted in this run. */
  chunks: IngestedChunk[];
  /** Structured entities/relations extracted per chunk (phase 2). */
  extractions: ChunkExtraction[];
}

/**
 * 只从成功源产出 chunk/edge 并清理其旧衍生行。
 * 抽取失败或 all-merge-failed 的源保留既有可检索证据，不能被 invalidate。
 */
export function selectIngestArtifacts(
  outcome: Pick<IngestOutcome, "processed" | "chunks" | "extractions">,
): { chunks: IngestedChunk[]; extractions: ChunkExtraction[]; invalidateSources: string[] } {
  const okSources = new Set(outcome.processed.filter((p) => p.ok).map((p) => p.filename));
  return {
    chunks: outcome.chunks.filter((c) => okSources.has(c.sourceFile)),
    extractions: outcome.extractions.filter((e) => okSources.has(e.sourceFile)),
    invalidateSources: [...okSources],
  };
}

/**
 * 增量抽取（设计 003 §3.6 + wiki-ingest-optimization）：
 * 阶段1 并行 LLM 抽取 → 已删源级联清理 → 阶段2 串行 merge 落盘 → overview。
 * 不在此更新 source 表 / 不重建索引——那些交由 ingest() 在同一事务内完成（强一致）。
 * 全部失败检测不在此 throw，由上层 WikiSourceManager.ingest 写事务后判定。
 *
 * 导出供编排层单测（进度相位 / skipped / 全失败不 throw）。
 */
export async function runIngestIncremental(
  projectPath: string,
  oldStates: Map<string, { sha256: string; status: SourceStatus }>,
  llmConfig: any,
  onProgress?: ProgressFn,
  globalLlmLimit?: LimitFunction,
  injectedLlm?: LlmClient,
): Promise<IngestOutcome> {
  const { extractSourceDetailed, commitCandidates, scanExistingPages } = await import("./ingest-v2/index.js");
  const report = createThrottledProgressFn(onProgress);
  const sourcesDir = join(projectPath, "raw", "sources");
  if (!existsSync(sourcesDir)) {
    log.warn("runIngest: raw/sources 不存在，跳过", { projectPath });
    return { results: [], processed: [], deletedSources: [...oldStates.keys()], chunks: [], extractions: [] };
  }

  // 扫描磁盘源，算 sha。filename = 相对 sourcesDir 的 posix 路径（与 rawWrite 的 filename 对齐）。
  // sha 打在**原始字节**上（与 rawWrite 登记口径一致）：换解析库或调转换配置都不会改变 sha，
  // 避免存量文件被误判为变更而全量重跑 LLM。对纯文本文件与 sha256(utf-8 字符串) 等价。
  const disk = findSourceFiles(sourcesDir).map((abs) => {
    const bytes = readFileSync(abs);
    return {
      abs,
      filename: relative(sourcesDir, abs).replace(/\\/g, "/"),
      sha256: sha256Bytes(bytes),
      size: bytes.length,
    };
  });

  const { toIngest, skipped, deleted } = classifySources(disk, oldStates);
  const skippedCount = skipped.length;
  const toIngestSet = new Set(toIngest);
  const toIngestDisk = disk.filter((d) => toIngestSet.has(d.filename));
  log.info("runIngest 增量分类", {
    projectPath,
    disk: disk.length,
    toIngest: toIngest.length,
    skipped: skipped.length,
    deleted: deleted.length,
  });

  const existingPages = scanExistingPages(projectPath);
  const concurrency = getIngestConcurrency();
  const wikiLimit = pLimit(concurrency);

  // ── 阶段1：并行 LLM 抽取 ──
  report?.({
    phase: "extracting",
    total: toIngestDisk.length,
    completed: 0,
    failed: 0,
    skipped: skippedCount,
    percent: 0,
  });

  let completed = 0;
  let failed = 0;

  const tasks = toIngestDisk.map((d) =>
    wikiLimit(async () => {
      const t0 = Date.now();
      try {
        const detail = await withSpan("ingest-source", async (span) => {
          span.setAttribute("source.name", d.filename);
          const run = () =>
            extractSourceDetailed(projectPath, d.abs, llmConfig, existingPages, {
              sourceName: d.filename,
              ...(injectedLlm ? { llm: injectedLlm } : {}),
            });
          return globalLlmLimit ? globalLlmLimit(run) : run();
        });
        completed++;
        report?.({
          phase: "extracting",
          total: toIngestDisk.length,
          completed,
          failed,
          skipped: skippedCount,
          percent: Math.round(((completed + failed) / Math.max(toIngestDisk.length, 1)) * 90),
        });
        log.info("runIngest 单源抽取完成", {
          source: d.filename,
          candidates: detail.candidates.size,
          chunks: detail.chunks.length,
          relations: detail.extractions.reduce((n, e) => n + e.relations.length, 0),
          ms: Date.now() - t0,
        });
        return { ...d, ok: true as const, candidates: detail.candidates, chunks: detail.chunks, extractions: detail.extractions, error: null };
      } catch (err) {
        failed++;
        report?.({
          phase: "extracting",
          total: toIngestDisk.length,
          completed,
          failed,
          skipped: skippedCount,
          percent: Math.round(((completed + failed) / Math.max(toIngestDisk.length, 1)) * 90),
        });
        log.error("runIngest 单源抽取失败", {
          source: d.filename,
          ms: Date.now() - t0,
          error: String(err),
        });
        return {
          ...d,
          ok: false as const,
          candidates: new Map<string, string>(),
          chunks: [] as IngestedChunk[],
          extractions: [] as ChunkExtraction[],
          error: String(err),
        };
      }
    }),
  );

  const extractResults = await Promise.all(tasks);

  // ── 已删源级联清理（与现有逻辑对齐）──
  if (deleted.length > 0) {
    try {
      const { deleteSourceFiles } = await import("./ingest-v2/cascade.js");
      await deleteSourceFiles(
        projectPath,
        deleted.map((fn) => join(sourcesDir, fn)),
        { logReason: "wiki/ingest/removed-source" },
      );
    } catch (err) {
      log.warn("已删源级联清理失败", { error: String(err) });
    }
  }

  // ── 阶段2：串行落盘合并 ──
  report?.({
    phase: "merging",
    total: toIngestDisk.length,
    completed,
    failed,
    skipped: skippedCount,
    percent: 90,
  });

  const successResults = extractResults.filter((r) => r.ok);
  const allCandidates = successResults.map((r) => ({
    sourceFilename: r.filename,
    candidates: r.candidates,
  }));

  // B-1：仅在有候选需 merge/overview 时建 client；失败不 throw，保证上层仍能写 source 状态。
  // 纯 no-op（toIngest=0）或抽取全失败时不建 client（commit 只 rebuild index，不调 LLM）。
  let llm: import("./ingest-v2/llm.js").LlmClient | undefined = injectedLlm;
  if (!llm && allCandidates.length > 0) {
    try {
      const { createLlmClient } = await import("./ingest-v2/llm.js");
      llm = createLlmClient(llmConfig);
    } catch (err) {
      log.error("创建 LLM client 失败（阶段2 merge/overview 将降级，source 状态仍会落库）", {
        error: String(err),
      });
    }
  }

  // 无成功抽取时仍可能需要在级联删除后重建 index.md；skipLog 避免空 batch 日志
  const { written, mergeErrors } = await commitCandidates(projectPath, allCandidates, llm, {
    globalLlmLimit,
    skipLog: allCandidates.length === 0,
  });

  if (mergeErrors.length > 0) {
    log.warn("阶段2 合并部分页失败", { count: mergeErrors.length, errors: mergeErrors });
  }

  // ── 源状态判定（必须在 commitCandidates 之后）──
  const processed: ProcessedSource[] = extractResults.map((r) => {
    if (!r.ok) {
      return { filename: r.filename, sha256: r.sha256, size: r.size, ok: false, error: r.error };
    }
    const sourcePages = [...r.candidates.keys()];
    const allMergeFailed =
      sourcePages.length > 0 &&
      sourcePages.every((p) => mergeErrors.some((e) => e.source === r.filename && e.relPath === p)) &&
      !sourcePages.some((p) => written.includes(p));
    return {
      filename: r.filename,
      sha256: r.sha256,
      size: r.size,
      ok: !allMergeFailed,
      error: allMergeFailed ? "all candidates merge failed" : null,
    };
  });

  // ── 阶段3：overview（FTS 索引由上层 ingest 写事务完成）──
  report?.({
    phase: "indexing",
    total: toIngestDisk.length,
    completed,
    failed,
    skipped: skippedCount,
    percent: 98,
  });

  if (successResults.length > 0) {
    if (!llm) {
      log.warn("overview 跳过：LLM client 不可用（不影响摄取）");
    } else {
      try {
        const { generateOverview } = await import("./ingest-v2/overview.js");
        const runOverview = () => generateOverview(projectPath, llm);
        await (globalLlmLimit ? globalLlmLimit(runOverview) : runOverview());
      } catch (err) {
        log.warn("overview 生成失败（不影响摄取）", { error: String(err) });
      }
    }
  }

  const results = extractResults.map((r) => {
    if (!r.ok) return { source: r.filename, filesWritten: [] as string[], error: r.error };
    const sourcePages = [...r.candidates.keys()];
    const filesWritten = sourcePages.filter((p) => written.includes(p));
    return { source: r.filename, filesWritten, error: null };
  });

  const okCount = processed.filter((p) => p.ok).length;
  log.info("runIngest 全部完成", {
    total: results.length,
    ok: okCount,
    failed: results.length - okCount,
    written: written.length,
  });

  // 全部失败检测：不在此处 throw（由上层写事务后判定，保证 source 状态已持久化）。
  return {
    results,
    processed,
    deletedSources: deleted,
    chunks: successResults.flatMap((r) => r.chunks),
    extractions: successResults.flatMap((r) => r.extractions),
  };
}

/**
 * 扫描 raw/sources 下所有**可抽取**的源文件。
 *
 * 只收 `isExtractable()` 为真的格式（`converter !== "none"`）——
 * 图片等不可抽取的格式会被排除，避免 ingest 阶段对它们强行调用解析器而报错。
 *
 * 扩展名集合取自格式注册表（单一真源），新增格式时只改注册表，
 * 扫描侧自动跟随，无需再动本函数。扩展名比较统一走 `extOf()`，
 * 与上传侧一致，大小写不敏感（`.MD` / `.Markdown` / `.TXT` 等均命中）。
 * 按 `extOf()` 语义，无基名的隐藏文件（如 `.md`）视为无扩展名，不会命中。
 *
 * raw/sources 由服务端自身写入，这里用 `lstatSync` 且不跟随符号链接：
 * 避免损坏链接抛错或目录环路导致无限递归/越界读取。
 */
export function findSourceFiles(dir: string): string[] {
  const exts = new Set(extractableExtensions());
  const files: string[] = [];
  scanSourceDir(dir, exts, files);
  return files;
}

function scanSourceDir(dir: string, exts: ReadonlySet<string>, files: string[]): void {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      scanSourceDir(full, exts, files);
    } else if (stat.isFile() && exts.has(extOf(entry))) {
      files.push(full);
    }
  }
}

/** Relative posix source filenames under raw/sources (or [] when missing). */
function listSourceFileNames(projectPath: string): string[] {
  const sourcesDir = join(projectPath, "raw", "sources");
  if (!existsSync(sourcesDir)) return [];
  return findSourceFiles(sourcesDir)
    .map((abs) => relative(sourcesDir, abs).replace(/\\/g, "/"))
    .sort();
}

/**
 * Stable fingerprint of the page set + source file names. Persisted in index.db
 * meta so startup can verify the index instead of rewriting it every boot.
 */
export function computeIndexSignature(pages: WikiPage[], sourceFiles: string[]): string {
  const pageSig = pages
    .map((p) => `${p.id}\u0000${sha256(p.content)}`)
    .sort()
    .join("\u0001");
  return sha256(
    JSON.stringify({
      v: INDEX_SCHEMA_VERSION,
      pages: sha256(pageSig),
      sources: [...sourceFiles].sort(),
    }),
  );
}

/** Unique source chunks + page links + one vector per chunk. */
interface ChunkArtifacts {
  sourceChunks: SourceChunkRow[];
  links: PageChunkLinkRow[];
  vectors: ChunkVectorRow[];
}

/**
 * Turn ingest-produced source chunks into unique chunk rows + page links, then
 * embed each chunk once. The same source chunk may back many pages; its text and
 * vector are never duplicated. Embedding failure is non-fatal.
 */
async function prepareChunkArtifacts(
  pages: WikiPage[],
  ingestedChunks: IngestedChunk[],
  embedding: EmbeddingConfig | null | undefined,
): Promise<ChunkArtifacts> {
  const pageIds = new Set(pages.map((p) => p.id));
  const chunkByKey = new Map<string, SourceChunkRow>();
  const linkByKey = new Map<string, PageChunkLinkRow>();

  for (const chunk of ingestedChunks) {
    const chunkKey = `${chunk.sourceFile}\u0000${chunk.chunkIndex}`;
    if (!chunkByKey.has(chunkKey)) {
      chunkByKey.set(chunkKey, {
        source_file: chunk.sourceFile,
        chunk_index: chunk.chunkIndex,
        start_line: chunk.startLine,
        end_line: chunk.endLine,
        text: chunk.text,
        sha: chunk.sha,
      });
    }
    for (const pageId of chunk.pageIds) {
      if (!pageIds.has(pageId)) continue;
      const linkKey = `${pageId}\u0000${chunkKey}`;
      if (linkByKey.has(linkKey)) continue;
      linkByKey.set(linkKey, {
        page_id: pageId,
        source_file: chunk.sourceFile,
        chunk_index: chunk.chunkIndex,
      });
    }
  }

  const sourceChunks = [...chunkByKey.values()];
  const vectors: ChunkVectorRow[] = [];
  if (embedding && sourceChunks.length > 0) {
    try {
      // One embedding request per unique chunk (not per page).
      const vecs = await embedTexts(embedding, sourceChunks.map((c) => c.text));
      let i = 0;
      for (const chunk of sourceChunks) {
        const vec = vecs[i++];
        if (!vec || vec.length === 0) continue;
        vectors.push({
          source_file: chunk.source_file,
          chunk_index: chunk.chunk_index,
          dim: vec.length,
          vec: vectorToBlob(vec),
        });
      }
      log.info("chunk embedding 完成", {
        chunks: sourceChunks.length,
        links: linkByKey.size,
        vectors: vectors.length,
        dim: vectors[0]?.dim,
      });
    } catch (err) {
      log.warn("chunk embedding 失败，降级纯 BM25", { error: String(err) });
    }
  }
  return { sourceChunks, links: [...linkByKey.values()], vectors };
}

/** Resolve entity/relation names to page ids and produce typed edges. */
export function buildEntityEdges(
  pages: WikiPage[],
  extractions: ChunkExtraction[],
): EntityEdgeRow[] {
  if (extractions.length === 0) return [];
  const norm = (s: string): string => slugify(s);
  const pageByNorm = new Map<string, string>();
  for (const p of pages) {
    const idBase = p.id.split("/").pop() ?? p.id;
    for (const key of [p.id, idBase, p.title]) {
      const n = norm(key);
      if (n && !pageByNorm.has(n)) pageByNorm.set(n, p.id);
    }
  }
  // Entity name/alias → canonical name (alias merging).
  const canonicalByNorm = new Map<string, string>();
  for (const item of extractions) {
    for (const entity of item.entities) {
      const n = norm(entity.name);
      if (n && !canonicalByNorm.has(n)) canonicalByNorm.set(n, entity.name);
      for (const alias of entity.aliases ?? []) {
        const an = norm(alias);
        if (an && !canonicalByNorm.has(an)) canonicalByNorm.set(an, entity.name);
      }
    }
  }
  const resolve = (name: string): string | null => {
    const n = norm(name);
    if (!n) return null;
    const canonical = canonicalByNorm.get(n) ?? name;
    return pageByNorm.get(norm(canonical)) ?? pageByNorm.get(n) ?? null;
  };

  const out: EntityEdgeRow[] = [];
  const seen = new Set<string>();
  for (const item of extractions) {
    for (const rel of item.relations) {
      const sourceId = resolve(rel.source);
      const targetId = resolve(rel.target);
      if (!sourceId || !targetId || sourceId === targetId) continue;
      const key = `${sourceId}\u0000${targetId}\u0000${rel.label}\u0000${item.sourceChunk}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        source_id: sourceId,
        target_id: targetId,
        label: rel.label,
        kind: rel.kind,
        source_file: item.sourceFile,
        source_chunk: item.sourceChunk,
        weight: 1,
      });
    }
  }
  return out;
}

/** Build evidence chunks for reindex by reading raw/sources from disk (no LLM). */
async function collectChunksFromDisk(
  projectPath: string,
  pages: WikiPage[],
): Promise<IngestedChunk[]> {
  const sourcesDir = join(projectPath, "raw", "sources");
  if (!existsSync(sourcesDir)) return [];
  const bySource = new Map<string, string[]>();
  for (const p of pages) {
    for (const src of p.sources) {
      if (!bySource.has(src)) bySource.set(src, []);
      bySource.get(src)!.push(p.id);
    }
  }
  const out: IngestedChunk[] = [];
  for (const [sourceFile, pageIds] of bySource) {
    const abs = join(sourcesDir, sourceFile);
    if (!existsSync(abs)) continue;
    try {
      const { text } = await toSourceText({ bytes: readFileSync(abs), filename: basename(abs) });
      if (!text.trim()) continue;
      const chunks = chunkTextWithLines(text, { targetChars: 12_000 });
      chunks.forEach((c, i) => {
        out.push({
          sourceFile,
          chunkIndex: i,
          startLine: c.startLine,
          endLine: c.endLine,
          text: c.text,
          sha: sha256(c.text),
          pageIds,
        });
      });
    } catch (err) {
      log.warn("reindex 读取源失败，跳过", { source: sourceFile, error: String(err) });
    }
  }
  return out;
}

// ── Factory ──

export function createWikiSourceManager(dataDir: string): WikiSourceManager {
  const sources = new Map<string, WikiSourceState>();
  const stateFile = join(dataDir, "wiki-sources.json");
  /** Per-wiki read model/graph cache; invalidated on every index write. */
  const readModelCache = new LRUCache<string, { pg: PageGraph; metaById: Map<string, PageMeta> }>({
    max: 200,
  });
  /** Repeated-query embedding cache (keyed by endpoint/model + query). */
  const queryEmbeddingCache = new LRUCache<string, Float32Array>({ max: 256 });
  /** Shared per-wiki operation lock (ingest vs entity backfill). */
  const activeOperations = new Map<string, "ingest" | "backfill">();

  function acquireOperation(name: string, operation: "ingest" | "backfill"): void {
    const active = activeOperations.get(name);
    if (active) throw new WikiOperationBusyError(operation, active);
    activeOperations.set(name, operation);
  }

  function releaseOperation(name: string, operation: "ingest" | "backfill"): void {
    if (activeOperations.get(name) === operation) activeOperations.delete(name);
  }

  function getReadModel(name: string, db: DatabaseType.Database) {
    const cached = readModelCache.get(name);
    if (cached) return cached;
    const model = loadReadModel(db);
    readModelCache.set(name, model);
    return model;
  }

  function invalidateReadModel(name: string): void {
    readModelCache.delete(name);
  }

  mkdirSync(dataDir, { recursive: true });

  function persist() {
    writeFileSync(stateFile, JSON.stringify(Object.fromEntries(sources.entries()), null, 2), "utf-8");
  }

  function loadState() {
    if (!existsSync(stateFile)) return;
    try {
      const raw = JSON.parse(readFileSync(stateFile, "utf-8"));
      for (const [name, state] of Object.entries<any>(raw)) {
        if (state.status === "scanning") { state.status = "error"; state.error = "Restart"; }
        sources.set(name, state);
      }
    } catch { /* fresh start */ }
  }

  function scanWikiDir(projectPath: string): WikiPage[] {
    const wikiDir = join(projectPath, "wiki");
    if (!existsSync(wikiDir)) throw new Error(`wiki/ not found: ${wikiDir}`);
    const pages: WikiPage[] = [];
    scanRecursive(wikiDir, wikiDir, pages);
    return pages;
  }

  function scanRecursive(baseDir: string, dir: string, pages: WikiPage[]) {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) { if (entry !== "media") scanRecursive(baseDir, full, pages); }
      else if (entry.endsWith(".md")) {
        try {
          const content = readFileSync(full, "utf-8");
          const rel = full.slice(baseDir.length + 1);
          const id = rel.replace(/\.md$/, "").replace(/\\/g, "/");
          const fm = extractFrontmatter(content);
          pages.push({ id, title: fm.title || basename(entry, ".md").replace(/-/g, " "), type: fm.type, path: full, relPath: `wiki/${rel}`, content, sources: fm.sources, links: extractWikilinks(content), description: fm.description });
        } catch { /* skip */ }
      }
    }
  }

  /** 重建 wiki 的 index.db 索引（幂等建库 → 事务重建三表 → 驱逐读连接防 stale）。 */
  function rebuildIndex(
    name: string,
    pages: WikiPage[],
    derived: Pick<
      WriteIndexOptions,
      "sourceChunks" | "links" | "vectors" | "entityEdges" | "invalidateSources" | "embeddingModel" | "rebuildChunks"
    > = {},
  ): WikiGraphStats {
    const state = sources.get(name);
    if (!state) throw new Error(`rebuildIndex: unknown wiki ${name}`);
    initIndexDb(state.path); // 幂等：首次注册即建库+新表；已存在则只补建缺失表
    const sourceFiles = listSourceFileNames(state.path);
    const stats = withWriteDb(state.path, (db) =>
      writeIndex(db, pages, {
        ...derived,
        sourceFiles,
        buildSignature: computeIndexSignature(pages, sourceFiles),
      }),
    );
    invalidateReadModel(name);
    evictWikiDb(name); // 丢弃可能持有旧快照的读连接，下次查询重开
    reportGraphStats(name, stats);
    return stats;
  }

  /** Async entity/triple vector sidecar refresh; never throws. */
  async function refreshEntityVectorSidecar(
    name: string,
    pages: WikiPage[],
    embedding: EmbeddingConfig | null | undefined,
    edgesOverride?: EntityEdgeRow[],
    opts?: { force?: boolean },
  ): Promise<EntityVectorsStatus> {
    if (!embedding) return { entries: 0, skipped: false, reason: "no-embedding" };
    const state = sources.get(name);
    if (!state) return { entries: 0, skipped: false, reason: "wiki-not-found" };
    try {
      const edges =
        edgesOverride !== undefined
          ? edgesOverride
          : readEntityEdges(getReadDb(name, state.path));
      const status = await generateEntityVectors(state.path, pages, edges, embedding, opts);
      if (status.error) {
        log.warn("entity-vectors sidecar 生成失败（检索将退化为无向量种子）", {
          name,
          reason: status.reason,
          error: status.error,
          edges: edges.length,
          model: embedding.model,
        });
      }
      return status;
    } catch (err) {
      const error = String(err);
      log.warn("entity-vectors sidecar 生成失败（忽略）", { name, error });
      return { entries: 0, skipped: false, error, reason: "sidecar-error" };
    }
  }

  /** True when index.db exists, schema is current and pages/sources match disk. */
  function indexSignatureCurrent(name: string, pages: WikiPage[]): boolean {
    const state = sources.get(name);
    if (!state) return false;
    try {
      const db = getReadDb(name, state.path);
      if (readMeta(db, "schema_version") !== String(INDEX_SCHEMA_VERSION)) return false;
      const sourceFiles = listSourceFileNames(state.path);
      if (readMeta(db, "build_signature") !== computeIndexSignature(pages, sourceFiles)) return false;
      const row = db.prepare("SELECT COUNT(*) AS n FROM page_meta").get() as { n: number };
      return row.n === pages.length;
    } catch {
      return false;
    }
  }

  /** 记录图质量统计：坏链是可直接修复的图缺陷，单独告警。 */
  function reportGraphStats(name: string, stats: WikiGraphStats): void {
    log.info("wiki 图质量", { name, ...stats });
    if (stats.brokenLinks > 0) {
      log.warn("wiki 存在无法解析的 wikilink", { name, brokenLinks: stats.brokenLinks });
    }
  }

  async function searchInternal(
    name: string,
    query: string,
    limit: number,
    options: SearchOptions,
  ): Promise<SearchResponse> {
    const searchStarted = performance.now();
    let embeddingMs = 0;
    let vectorMs = 0;
    let graphMs = 0;
    let rewriteMs = 0;
    let rerankMs = 0;
    const empty: SearchResponse = { results: [], links: [], count: 0 };
    const state = sources.get(name);
    if (!state) return empty;

    let db: DatabaseType.Database;
    try {
      db = getReadDb(name, state.path);
    } catch {
      // 库不存在（wiki 未 ingest/未建索引）→ 返回空，与旧"无引擎"行为一致。
      return empty;
    }

    const hop = clamp(options.hop ?? DEFAULT_HOP, 0, HOP_LIMIT);
    const graphMode = options.graphMode ?? (hop > 0 ? "entity-ppr" : undefined);
    const decay = clamp(options.decay ?? DEFAULT_DECAY, 0, 1);
    const minScore = options.minScore ?? DEFAULT_MIN_SCORE;
    const finalLimit = limit > 0 ? limit : DEFAULT_LIMIT;

    // Pull a slightly oversized seed pool so fusion/graph expansion still has
    // something to walk from when `limit` is small but `hop>0` is requested.
    const seedPoolSize = Math.max(finalLimit, hop > 0 ? finalLimit * 2 : finalLimit, 40);
    let bm25: Array<{ id: string; score: number }> = [];
    try {
      bm25 = ftsSearch(db, query, seedPoolSize);
    } catch (err) {
      // Corrupt/missing FTS should not fail the request; vector recall may
      // still return results, otherwise the response is an empty result set.
      log.warn("FTS 检索失败，降级为空 BM25 集合", { name, error: String(err) });
    }
    const tokens = tokenize(query);
    let bm25Ranked = rerankBm25ByTitle(db, bm25, tokens);

    // ── Optional query rewrite / deterministic keyword expansion ──
    const rewriteDisabled = options.rewrite === null;
    const rewriteCfg =
      options.rewrite !== undefined ? options.rewrite : rewriteFromLlmConfig(options.llm);
    const hybridKeywordsFusion =
      options.hybridKeywordsFusion ?? options.llm?.hybridKeywordsFusion ?? true;
    const hybridKeywordsWeightRaw =
      options.hybridKeywordsWeight ?? options.llm?.hybridKeywordsWeight ?? 0.5;
    const hybridKeywordsWeight = Number.isFinite(hybridKeywordsWeightRaw)
      ? Math.max(0, hybridKeywordsWeightRaw)
      : 0.5;
    const hybridKeywordsCandidates =
      options.hybridKeywordsCandidates ?? options.llm?.hybridKeywordsCandidates ?? false;
    // A caller-supplied rewrite/keyword option opts in explicitly. Hybrid
    // keyword fusion (on by default) also opts in, but when no rewrite config
    // or options are supplied keyword expansion is withheld from pure BM25
    // paths so baseline BM25 output stays byte-identical.
    const explicitRewriteOptIn =
      (options.rewrite !== undefined && options.rewrite !== null) ||
      options.keywordsSource !== undefined ||
      hybridKeywordsFusion;
    const keywordExpansionOnlyForHybrid =
      hybridKeywordsFusion &&
      rewriteCfg === null &&
      options.rewrite === undefined &&
      options.keywordsSource === undefined;
    const rewriteMode = rewriteCfg?.mode ?? "keywords";
    const explicitKeywordsSource =
      options.keywordsSource ??
      rewriteCfg?.keywordsSource ??
      options.llm?.rewriteKeywordsSource;
    const keywordsSource: KeywordsSource = explicitKeywordsSource ?? "deterministic";
    const rewriteMaxKeywords =
      options.rewrite?.maxKeywords ??
      rewriteCfg?.maxKeywords ??
      options.llm?.rewriteMaxKeywords;
    const weightedRewriteFusion =
      options.rewriteWeightedFusion ??
      rewriteCfg?.weightedFusion ??
      options.llm?.rewriteWeightedFusion === true;
    const keywordTailReplace =
      options.rewriteKeywordTailReplace ??
      rewriteCfg?.keywordTailReplace ??
      options.llm?.rewriteKeywordTailReplace === true;
    const keywordFusionEnabled =
      options.rewriteKeywordFusion ??
      rewriteCfg?.keywordFusion ??
      options.llm?.rewriteKeywordFusion ??
      true;
    const keywordGateScore =
      options.rewriteKeywordGateScore ??
      rewriteCfg?.keywordGateScore ??
      options.llm?.rewriteKeywordGateScore ??
      DEFAULT_REWRITE_KEYWORD_GATE_SCORE;
    const rewriteBaseWeight =
      options.rewriteBaseWeight ??
      rewriteCfg?.baseWeight ??
      options.llm?.rewriteBaseWeight ??
      DEFAULT_REWRITE_BASE_WEIGHT;
    const rewriteKeywordWeight =
      options.rewriteKeywordWeight ??
      rewriteCfg?.keywordWeight ??
      options.llm?.rewriteKeywordWeight ??
      DEFAULT_REWRITE_KEYWORD_WEIGHT;
    const rewriteProtectTop1 =
      options.rewriteProtectTop1 ??
      rewriteCfg?.protectTop1 ??
      options.llm?.rewriteProtectTop1 ??
      true;
    const rerankCfg =
      options.rerank !== undefined ? options.rerank : rerankFromLlmConfig(options.llm);
    const entityPprSeedWeight =
      options.entityPprSeedWeight ?? options.llm?.entityPprSeedWeight ?? 0.8;
    const entityPprVectorSeedWeight = Math.max(
      0,
      options.entityPprVectorSeedWeight ?? options.llm?.entityPprVectorSeedWeight ?? 0,
    );
    const entityPprSeedDecayRaw =
      options.entityPprSeedDecay ?? options.llm?.entityPprSeedDecay ?? 0.12;
    const entityPprSeedDecay = Number.isFinite(entityPprSeedDecayRaw)
      ? Math.max(0, entityPprSeedDecayRaw)
      : 1;
    const entityPprSeedFloorRaw =
      options.entityPprSeedFloor ?? options.llm?.entityPprSeedFloor ?? 0;
    const entityPprSeedFloor = Number.isFinite(entityPprSeedFloorRaw)
      ? clamp(entityPprSeedFloorRaw, 0, 1)
      : 0;
    const entityPprPageScaleRaw =
      options.entityPprPageScale ?? options.llm?.entityPprPageScale ?? 1;
    const entityPprPageScale = Number.isFinite(entityPprPageScaleRaw)
      ? Math.max(0, entityPprPageScaleRaw)
      : 1;
    const entityPprEntityScaleRaw =
      options.entityPprEntityScale ?? options.llm?.entityPprEntityScale ?? 1;
    const entityPprEntityScale = Number.isFinite(entityPprEntityScaleRaw)
      ? Math.max(0, entityPprEntityScaleRaw)
      : 1;
    const entityPprSeedTopK =
      options.entityPprSeedTopK ?? options.llm?.entityPprSeedTopK ?? 8;
    const entityPprStructuralFilter =
      options.entityPprStructuralFilter ?? options.llm?.entityPprStructuralFilter ?? false;
    const entityPprDepth1Boost =
      options.entityPprDepth1Boost ?? options.llm?.entityPprDepth1Boost ?? false;
    const entityPprPageSeedWeight =
      options.entityPprPageSeedWeight ?? options.llm?.entityPprPageSeedWeight ?? 1;
    const entityPprBm25Seeds =
      options.entityPprBm25Seeds ?? options.llm?.entityPprBm25Seeds ?? true;
    const entityPprRerank = options.entityPprRerank ?? options.llm?.entityPprRerank ?? false;
    const entityPprRerankCandidatesRaw =
      options.entityPprRerankCandidates ?? options.llm?.entityPprRerankCandidates ?? 20;
    const entityPprRerankCandidates = Number.isFinite(entityPprRerankCandidatesRaw)
      ? Math.max(1, Math.floor(entityPprRerankCandidatesRaw))
      : 20;
    const rerankHybridSafe = rerankCfg?.hybridSafe !== false;
    const rerankHybridGateScore = rerankCfg?.hybridGateScore ?? 12;
    /** Multiquery variant BM25 rankings, fused with a lower weight than original. */
    const expansionBm25Lists: Array<{ ids: string[]; weight: number }> = [];
    /** Keyword-expanded BM25 rankings reserved for hybrid RRF fusion (opt-in). */
    const hybridKeywordLists: Array<{ ids: string[]; weight: number }> = [];
    /** Keyword-expanded BM25 top10 candidates merged into the rerank pool (opt-in). */
    const hybridKeywordCandidateHits: Array<{ id: string; score: number }> = [];
    /** HyDE passage / multiquery variants embedded for extra vector recall. */
    const expansionEmbedTexts: Array<{ text: string; weight: number; tokens: string[] }> = [];
    if (
      !rewriteDisabled &&
      (rewriteCfg ||
        (explicitRewriteOptIn &&
          rewriteMode === "keywords" &&
          keywordsSource === "deterministic"))
    ) {
      const rewriteStarted = performance.now();
      if (rewriteMode === "keywords") {
        let keywords: string[] = [];
        if (keywordsSource === "deterministic") {
          keywords = deterministicKeywords(query, rewriteMaxKeywords);
        } else if (rewriteCfg) {
          try {
            keywords = await rewriteQuery(query, rewriteCfg);
          } catch {
            keywords = [];
          }
        }
        rewriteMs = performance.now() - rewriteStarted;
        if (keywords.length > 0) {
          const cleanedKeywords = keywords.map((kw) => kw.trim()).filter(Boolean);
          if (hybridKeywordsFusion && hybridKeywordsWeight > 0 && cleanedKeywords.length > 0) {
            const keywordListLimit =
              keywordsSource === "deterministic" ? 10 : seedPoolSize;
            for (const cleaned of cleanedKeywords) {
              try {
                const kwHits = rerankBm25ByTitle(
                  db,
                  ftsSearch(db, cleaned, keywordListLimit),
                  tokenize(cleaned),
                );
                if (kwHits.length > 0) {
                  hybridKeywordLists.push({
                    ids: kwHits.map((h) => h.id),
                    weight: hybridKeywordsWeight,
                  });
                }
              } catch {
                /* a single failed expansion must not break search */
              }
            }
          }
          if (hybridKeywordsCandidates && cleanedKeywords.length > 0) {
            const seen = new Set(hybridKeywordCandidateHits.map((h) => h.id));
            for (const cleaned of cleanedKeywords) {
              try {
                const kwHits = rerankBm25ByTitle(
                  db,
                  ftsSearch(db, cleaned, 10),
                  tokenize(cleaned),
                );
                for (const h of kwHits) {
                  if (seen.has(h.id)) continue;
                  seen.add(h.id);
                  hybridKeywordCandidateHits.push({ id: h.id, score: h.score });
                }
              } catch {
                /* a single failed expansion must not break search */
              }
            }
          }
          const baselineTop1 = bm25Ranked[0];
          const baselineTop1Score = baselineTop1?.score ?? 0;
          const useKeywordFusion =
            !keywordExpansionOnlyForHybrid &&
            cleanedKeywords.length > 0 &&
            (weightedRewriteFusion ||
              (keywordFusionEnabled && baselineTop1Score < keywordGateScore));
          if (useKeywordFusion) {
            // Query-level gate: low-confidence baseline BM25 (top1 below the
            // threshold) fuses original w=2 with each keyword list w=1 via
            // RRF, then protects the baseline top1 at index 0.
            const keywordLists: Array<{ ids: string[]; weight: number }> = [];
            const keywordListLimit =
              keywordsSource === "deterministic" ? 10 : seedPoolSize;
            for (const cleaned of cleanedKeywords) {
              try {
                const kwHits = rerankBm25ByTitle(
                  db,
                  ftsSearch(db, cleaned, keywordListLimit),
                  tokenize(cleaned),
                );
                if (kwHits.length > 0) {
                  keywordLists.push({
                    ids: kwHits.map((h) => h.id),
                    weight: rewriteKeywordWeight,
                  });
                }
              } catch {
                /* a single failed expansion must not break search */
              }
            }
            if (keywordLists.length > 0) {
              const originalIds = bm25Ranked.map((h) => h.id);
              const originalSet = new Set(originalIds);
              const fused = rrfFuseWeighted(
                [{ ids: originalIds, weight: rewriteBaseWeight }, ...keywordLists],
                RRF_K,
              );
              const positiveScores = bm25Ranked.map((h) => h.score).filter((s) => s > 0);
              const maxBase = positiveScores.length > 0 ? Math.max(...positiveScores) : 1;
              const maxFused = Math.max(0, ...fused.values());
              const scale = maxFused > 0 ? maxBase / maxFused : 1;
              let fusedHits = [...fused.entries()]
                .map(([id, score]) => ({ id, score: score * scale }))
                .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
              if (rewriteProtectTop1 && baselineTop1 && originalSet.has(baselineTop1.id)) {
                const topEntry = fusedHits.find((h) => h.id === baselineTop1.id) ?? {
                  id: baselineTop1.id,
                  score: baselineTop1.score,
                };
                const maxScore = Math.max(
                  baselineTop1.score,
                  topEntry.score,
                  ...fusedHits.map((h) => h.score),
                );
                fusedHits = [
                  { id: baselineTop1.id, score: maxScore },
                  ...fusedHits.filter((h) => h.id !== baselineTop1.id),
                ];
              }
              bm25Ranked = fusedHits;
            }
          } else if (cleanedKeywords.length > 0 && keywordsSource === "llm") {
            // Safe fallback: keyword gate replaces only rank 5 when the first
            // keyword whose FTS top1 is outside the baseline top5 provides a
            // new candidate; remaining keyword hits still append after the
            // original ranking and never affect the top5.
            if (keywordTailReplace && bm25Ranked.length >= 5) {
              const baselineTop5 = new Set(bm25Ranked.slice(0, 5).map((h) => h.id));
              for (const cleaned of cleanedKeywords) {
                try {
                  const topHits = ftsSearch(db, cleaned, 10);
                  const top1 = topHits[0];
                  if (!top1 || baselineTop5.has(top1.id)) continue;
                  bm25Ranked = [
                    ...bm25Ranked.slice(0, 4),
                    { id: top1.id, score: top1.score },
                    ...bm25Ranked.slice(4),
                  ];
                  break;
                } catch {
                  /* a single failed expansion must not break search */
                }
              }
            }
            const expandedLists: string[][] = [];
            for (const cleaned of cleanedKeywords) {
              try {
                const kwHits = rerankBm25ByTitle(
                  db,
                  ftsSearch(db, cleaned, seedPoolSize),
                  tokenize(cleaned),
                );
                if (kwHits.length > 0) expandedLists.push(kwHits.map((h) => h.id));
              } catch {
                /* a single failed expansion must not break search */
              }
            }
            if (expandedLists.length > 0) {
              const originalIds = bm25Ranked.map((h) => h.id);
              const originalSet = new Set(originalIds);
              const expandedFused = rrfFuseWeighted(
                expandedLists.map((ids) => ({ ids, weight: 1 })),
              );
              const extra = [...expandedFused.entries()]
                .filter(([id]) => !originalSet.has(id))
                .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
              if (extra.length > 0) {
                const positiveScores = bm25Ranked.map((h) => h.score).filter((s) => s > 0);
                const tail =
                  positiveScores.length > 0 ? Math.min(...positiveScores) * 0.5 : 1;
                const maxExtra = Math.max(0, ...extra.map(([, score]) => score));
                const scale = maxExtra > 0 ? tail / maxExtra : 1;
                const extraHits = extra.map(([id, score]) => ({ id, score: score * scale }));
                bm25Ranked = [...bm25Ranked, ...extraHits];
              }
            }
          }
        }
      } else {
        let expansion: Awaited<ReturnType<typeof expandQuery>> | null = null;
        try {
          expansion = await expandQuery(query, rewriteCfg);
        } catch {
          expansion = null;
        }
        rewriteMs = performance.now() - rewriteStarted;
        if (rewriteMode === "hyde") {
          if (expansion?.hyde) {
            expansionEmbedTexts.push({
              text: expansion.hyde,
              weight: weightedRewriteFusion ? 1 : 0.5,
              tokens: tokenize(expansion.hyde),
            });
          }
        } else if (expansion?.variants.length) {
          for (const variant of expansion.variants.slice(0, 3)) {
            try {
              const variantTokens = tokenize(variant);
              const variantHits = rerankBm25ByTitle(
                db,
                ftsSearch(db, variant, seedPoolSize),
                variantTokens,
              );
              if (variantHits.length > 0) {
                expansionBm25Lists.push({ ids: variantHits.map((h) => h.id), weight: 1 });
              }
              expansionEmbedTexts.push({
                text: variant,
                weight: weightedRewriteFusion ? 1 : 0.5,
                tokens: variantTokens,
              });
            } catch {
              /* a single failed variant must not break search */
            }
          }
        }
      }
    }

    // ── Optional vector recall (phase 1) ──
    let queryVec: Float32Array | undefined;
    let vectorHits: ReturnType<typeof mapChunkHitsToPages> = [];
    let vectorRows: ReturnType<typeof readAllChunkVectors> | undefined;
    const embeddingCfg = options.embedding ?? null;

    // Upgrade path: an existing wiki whose index.db predates page_chunk has no
    // evidence. Backfill lazily on first search (no LLM), then reopen the read
    // connection because reindex evicts it. Deduped per (wiki, embedding model).
    const backfillKey = `${name}\u0000${embeddingCfg?.model ?? "bm25"}`;
    if (!evidenceAttempted.has(backfillKey)) {
      try {
        const result = await ensureEvidence(name, embeddingCfg);
        // Only successful / definitive outcomes are cached. A transient error
        // must be retried by a later search instead of being pinned forever.
        if (result.reason !== "error") evidenceAttempted.add(backfillKey);
        if (result.backfilled) {
          db = getReadDb(name, state.path);
          log.info("检索前 evidence 已回填", { name, chunks: result.chunks, vectors: result.vectors });
        }
      } catch (err) {
        log.warn("检索前 evidence 回填失败，继续检索（下次请求会重试）", { name, error: String(err) });
      }
    }

    // Graph/read-model failure must degrade to direct text hits, never 500.
    // The model is also needed for query-aware vector→page mapping.
    let pg: PageGraph;
    let metaById: Map<string, PageMeta>;
    try {
      const graphStarted = performance.now();
      const model = getReadModel(name, db);
      graphMs += performance.now() - graphStarted;
      pg = model.pg;
      metaById = model.metaById;
    } catch (err) {
      log.warn("读取 wiki 图模型失败，降级为直接命中（不做图扩展）", {
        name,
        error: String(err),
      });
      pg = emptyPageGraph();
      try {
        metaById = loadMetaById(db);
      } catch (metaErr) {
        log.warn("读取 page_meta 失败，结果将为空", { name, error: String(metaErr) });
        metaById = new Map();
      }
    }

    const expansionVectorLists: Array<{ ids: string[]; weight: number }> = [];
    if (embeddingCfg) {
      try {
        const storedModel = readMeta(db, "embedding_model");
        const rows = readAllChunkVectors(db);
        if (storedModel && storedModel !== embeddingCfg.model) {
          log.warn("索引 embedding 模型与当前配置不一致，跳过向量召回", {
            name,
            indexed: storedModel,
            configured: embeddingCfg.model,
          });
        } else if (rows.length > 0) {
          const embedStarted = performance.now();
          const cacheKey = `${embeddingCfg.baseUrl}\u0000${embeddingCfg.model}\u0000${query}`;
          let qv = queryEmbeddingCache.get(cacheKey);
          if (!qv) {
            const budgetMs = embeddingCfg.queryTimeoutMs ?? 3000;
            [qv] = await embedTexts(embeddingCfg, [query], {
              signal: AbortSignal.timeout(Math.max(100, budgetMs)),
            });
            if (qv && qv.length > 0) queryEmbeddingCache.set(cacheKey, qv);
          }
          embeddingMs += performance.now() - embedStarted;
          if (qv && qv.length > 0) {
            queryVec = qv;
            vectorRows = rows;
            const vectorStarted = performance.now();
            const docs: SourceVectorDoc[] = [];
            for (const row of rows) {
              const vec = blobToVector(row.vec);
              if (vec.length !== qv.length) continue;
              // Chunk text/line metadata comes from source_chunk at evidence time;
              // vector search only needs source/chunk identity + linked pages.
              docs.push({
                source_file: row.source_file,
                chunk_index: row.chunk_index,
                start_line: 0,
                end_line: 0,
                text: "",
                page_ids: row.page_ids ?? [],
                vec,
              });
            }
            // Vector hits are unique source chunks; expand to at most a few
            // query-relevant pages so one chunk linked to 69 pages cannot flood RRF.
            const chunkHits = vectorRankChunks(
              docs,
              qv,
              Math.max(seedPoolSize * 2, 40),
            );
            vectorHits = mapChunkHitsToPages(
              chunkHits,
              tokens,
              metaById,
              Math.max(seedPoolSize * 2, 40),
            );
            vectorMs += performance.now() - vectorStarted;

            // HyDE passage / multiquery variants: embed in one batch and add
            // extra vector rankings with lower weight than the original query.
            if (expansionEmbedTexts.length > 0) {
              try {
                const extraStarted = performance.now();
                const keyOf = (text: string) =>
                  `${embeddingCfg.baseUrl}\u0000${embeddingCfg.model}\u0000${text}`;
                const pending = [
                  ...new Set(
                    expansionEmbedTexts
                      .map((e) => e.text)
                      .filter((text) => !queryEmbeddingCache.has(keyOf(text))),
                  ),
                ];
                if (pending.length > 0) {
                  const budgetMs = embeddingCfg.queryTimeoutMs ?? 3000;
                  try {
                    const vecs = await embedTexts(embeddingCfg, pending, {
                      signal: AbortSignal.timeout(Math.max(100, budgetMs)),
                    });
                    for (let i = 0; i < pending.length; i++) {
                      const vec = vecs[i];
                      if (vec && vec.length > 0) queryEmbeddingCache.set(keyOf(pending[i]!), vec);
                    }
                  } catch (err) {
                    log.warn("expansion embedding 失败，仅使用原 query 向量", {
                      name,
                      error: String(err),
                    });
                  }
                }
                embeddingMs += performance.now() - extraStarted;
                const extraVectorStarted = performance.now();
                for (const item of expansionEmbedTexts) {
                  const ev = queryEmbeddingCache.get(keyOf(item.text));
                  if (!ev || ev.length !== qv.length) continue;
                  const extraChunkHits = vectorRankChunks(
                    docs,
                    ev,
                    Math.max(seedPoolSize * 2, 40),
                  );
                  const extraHits = mapChunkHitsToPages(
                    extraChunkHits,
                    item.tokens,
                    metaById,
                    Math.max(seedPoolSize * 2, 40),
                  );
                  if (extraHits.length > 0) {
                    expansionVectorLists.push({
                      ids: extraHits.map((h) => h.id),
                      weight: item.weight,
                    });
                  }
                }
                vectorMs += performance.now() - extraVectorStarted;
              } catch (err) {
                log.warn("expansion 向量召回失败，仅使用原 query 向量", {
                  name,
                  error: String(err),
                });
              }
            }
          }
        }
      } catch (err) {
        log.warn("query embedding 失败，降级纯 BM25", { name, error: String(err) });
        queryVec = undefined;
        vectorHits = [];
      }
    }

    // ── Fuse BM25 ⊕ vector with RRF (k=60), then expand the graph ──
    interface Seed {
      id: string;
      score: number;
    }
    let seeds: Seed[];
    const isHybrid = vectorHits.length > 0 || expansionVectorLists.length > 0;
    if (isHybrid) {
      const bm25Rankings = [
        { ids: bm25.map((h) => h.id), weight: BM25_RRF_WEIGHT },
        ...expansionBm25Lists,
        ...hybridKeywordLists,
      ];
      const vecRankings = [
        ...(vectorHits.length > 0
          ? [{ ids: vectorHits.map((h) => h.id), weight: 1 }]
          : []),
        ...expansionVectorLists,
      ];
      // Title/entity-link ranking: a page whose title contains a long query
      // token (e.g. "ColumnDialog", "MiTransferSelector") is a strong match and
      // gets a third RRF vote; this protects exact entity pages from generic
      // concept pages boosted by noisy vector neighbours.
      const titleRanked = bm25
        .map((h) => {
          const meta = metaById.get(h.id);
          if (!meta) return { id: h.id, score: 0 };
          let score = 0;
          for (const token of new Set(tokens)) {
            if (token.length >= 8 && meta.title.toLowerCase().includes(token.toLowerCase())) {
              score += token.length;
            }
          }
          return { id: h.id, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.id);
      const fused = rrfFuseWeighted([
        ...bm25Rankings,
        ...vecRankings,
        ...(titleRanked.length > 0 ? [{ ids: titleRanked, weight: 2 }] : []),
      ]);
      const maxBm25 = bm25.reduce((m, h) => Math.max(m, h.score), 0);
      const maxFused = Math.max(0, ...fused.values());
      // Keep scores on the same scale as BM25 so hop/decay/minScore keep their
      // existing meaning (RRF raw scores are ~0.01–0.03 and would all be dropped
      // by the default minScore=0.1).
      const scale = maxFused > 0 ? Math.max(maxBm25, 1) / maxFused : 1;
      seeds = [...fused.entries()]
        .map(([id, score]) => ({ id, score: score * scale }))
        .sort((a, b) => b.score - a.score)
        .slice(0, seedPoolSize);
      log.debug("wiki 混合检索 RRF", {
        name,
        bm25: bm25.length,
        vector: vectorHits.length,
        expandedVector: expansionVectorLists.length,
        fused: seeds.length,
      });
    } else if (expansionBm25Lists.length > 0) {
      // Multiquery without vectors: weighted RRF with original BM25 weighted
      // above each variant, scaled back onto the original BM25 score range.
      const fused = rrfFuseWeighted([
        { ids: bm25.map((h) => h.id), weight: BM25_RRF_WEIGHT },
        ...expansionBm25Lists,
      ]);
      const maxBm25 = bm25.reduce((m, h) => Math.max(m, h.score), 0);
      const maxFused = Math.max(0, ...fused.values());
      const scale = maxFused > 0 ? Math.max(maxBm25, 1) / maxFused : 1;
      seeds = [...fused.entries()]
        .map(([id, score]) => ({ id, score: score * scale }))
        .sort((a, b) => b.score - a.score)
        .slice(0, seedPoolSize);
    } else {
      // No embedding/vector data → BM25 with title/entity rerank. Keep the
      // full ftsSearch result (which already returned up to max(2*limit, 80)
      // rows): baseline parity requires no extra seedPoolSize truncation here.
      seeds = bm25Ranked.map((h) => ({ id: h.id, score: h.score }));
    }
    if (seeds.length === 0) return empty;

    seeds = seeds.filter((s) => metaById.has(s.id));
    if (options.seedLimit !== undefined && options.seedLimit > 0) {
      seeds = seeds.slice(0, options.seedLimit);
    }
    // Baseline BM25 seeds (pre-vector fusion) for entity-ppr graph expansion:
    // matches the no-embedding path so hybrid vector page seeds cannot dilute
    // entity/triple graph recall.
    let entityPprBaselineSeeds = bm25Ranked
      .map((h) => ({ id: h.id, score: h.score }))
      .filter((s) => metaById.has(s.id));
    if (options.seedLimit !== undefined && options.seedLimit > 0) {
      entityPprBaselineSeeds = entityPprBaselineSeeds.slice(0, options.seedLimit);
    }

    const baselineTop5 = seeds.slice(0, 5).map((s) => ({ ...s }));
    const baselineTop1Score = seeds[0]?.score ?? 0;
    let rerankSucceeded = false;
    let rerankOrderIds: string[] = [];
    const loadRerankChunks = (ids: string[]): Map<string, PageChunkRow[]> => {
      const byPage = new Map<string, PageChunkRow[]>();
      try {
        for (const row of readPageChunks(db, ids)) {
          const list = byPage.get(row.page_id);
          if (list) list.push(row);
          else byPage.set(row.page_id, [row]);
        }
      } catch (err) {
        log.debug("rerank 读取 evidence chunk 失败，回退摘要", { name, error: String(err) });
      }
      return byPage;
    };
    const rerankDocumentOf =
      (chunks: Map<string, PageChunkRow[]>) =>
      (id: string): string => {
        const meta = metaById.get(id);
        if (!meta) return id;
        let fallbackBody: string | undefined;
        if (!chunks.has(id)) {
          try {
            const fullPath = join(state.path, meta.relPath);
            if (fullPath.startsWith(state.path)) fallbackBody = readFileSync(fullPath, "utf-8");
          } catch {
            /* use snippet fallback */
          }
        }
        return buildRerankDocument(meta, chunks.get(id) ?? [], tokens, { fallbackBody });
      };
    // ── Optional cross-encoder rerank over top-N fused seeds ──
    if (rerankCfg && seeds.length > 1) {
      const rerankStarted = performance.now();
      try {
        const topN = Math.max(1, Math.min(rerankCfg.topN ?? 20, seeds.length));
        let rerankSeeds = seeds;
        let rerankCandidateLimit = topN;
        if (hybridKeywordsCandidates && isHybrid && hybridKeywordCandidateHits.length > 0) {
          const topPoolIds = new Set(seeds.slice(0, topN).map((s) => s.id));
          const additions = hybridKeywordCandidateHits.filter(
            (h) => metaById.has(h.id) && !topPoolIds.has(h.id),
          );
          if (additions.length > 0) {
            // Keyword-expanded candidates join the rerank pool without RRF
            // weight fusion; baseline seeds stay first for the fallback order.
            const addedIds = new Set(additions.map((h) => h.id));
            rerankSeeds = [
              ...seeds.slice(0, topN),
              ...additions,
              ...seeds.slice(topN).filter((s) => !addedIds.has(s.id)),
            ];
            rerankCandidateLimit = topN + additions.length;
          }
        }
        const candidateIds = rerankSeeds.slice(0, rerankCandidateLimit).map((s) => s.id);
        const rerankChunks = loadRerankChunks(candidateIds);
        const docOf = rerankDocumentOf(rerankChunks);
        const reranked = await rerankHits(
          rerankCandidateLimit === topN ? rerankCfg : { ...rerankCfg, topN: rerankCandidateLimit },
          query,
          rerankSeeds,
          (s) => docOf(s.id),
        );
        if (reranked.reranked) {
          seeds = reranked.hits;
          rerankSucceeded = true;
        }
      } catch {
        /* keep existing ordering */
      }
      rerankMs = performance.now() - rerankStarted;
      rerankOrderIds = seeds.map((s) => s.id);
    }

    let hits: GraphSearchHit[];
    let entityPprRankOrder: string[] | null = null;
    if (hop === 0) {
      hits = seeds.slice(0, finalLimit).map((s) => ({ id: s.id, score: s.score, hop: 0 }));
    } else {
      try {
        const bfsOpts = { hop, decay, minScore, maxNodes: EXPANSION_CAP };
        const bfsHits = graphMultiHopSearch(pg.graph, seeds, bfsOpts).slice(0, finalLimit);
        // Page-PPR result used as both the default graph mode and the strict
        // floor for explicit entity-ppr (so entity mode never ranks below PPR).
        const pagePprForQuery = (
          pure: boolean,
          hitLimit: number = finalLimit,
          seedList: Array<{ id: string; score: number }> = seeds,
          candidateBfsHits: GraphSearchHit[] = bfsHits,
        ): GraphSearchHit[] => {
          const pprAll = pprSearch(pg.digraph, seedList, {
            ...bfsOpts,
            damping: 0.85,
            fallbackGraph: pg.graph,
          });
          const pprHits = pprAll.slice(0, hitLimit);
          if (pure) return pprHits;
          // PPR safety + query-aware rerank: if PPR covers the BFS top-K,
          // use its order; otherwise keep the BFS candidate set (no recall
          // regression) and re-rank it with PPR mass + query title/snippet
          // relevance (so a query-relevant two-hop target can beat BFS order).
          const pprIds = new Set(pprHits.map((h) => h.id));
          const coversBfs = candidateBfsHits.every((h) => pprIds.has(h.id));
          if (coversBfs) return pprHits;
          const relevance = new Map<string, number>();
          for (const h of candidateBfsHits) {
            const meta = metaById.get(h.id);
            if (!meta) continue;
            relevance.set(h.id, lexicalChunkScore(`${meta.title} ${meta.snippet}`, tokens));
          }
          const maxSeed = seedList.reduce((m, s) => Math.max(m, s.score), 0);
          return rerankPprWithQuery(candidateBfsHits, pprAll, relevance, maxSeed * decay);
        };
        // Graph mode defaults to entity-ppr when hop>0 unless the caller
        // selects ppr/ppr-pure/bfs. entity-ppr fuses query-matched
        // entity/triple vector seeds from the sidecar and ranks discoveries
        // into top-K.
        const useEntityPpr = graphMode === "entity-ppr" || graphMode === "multihop";
        const hasExplicitLegacyEntityPprTuning =
          options.entityPprSeedWeight !== undefined ||
          options.entityPprVectorSeedWeight !== undefined ||
          options.entityPprSeedDecay !== undefined ||
          options.entityPprSeedFloor !== undefined ||
          options.entityPprPageScale !== undefined ||
          options.entityPprEntityScale !== undefined ||
          options.entityPprSeedTopK !== undefined ||
          options.entityPprStructuralFilter !== undefined ||
          options.entityPprDepth1Boost !== undefined ||
          options.entityPprPageSeedWeight !== undefined ||
          options.entityPprBm25Seeds !== undefined ||
          options.entityPprRerank !== undefined ||
          options.entityPprRerankCandidates !== undefined;
        // Default-on for `entity-ppr`/`multihop` at hop <= 2; explicit legacy
        // tuning options keep the original entity-PPR path untouched.
        const useMultihop =
          useEntityPpr &&
          hop <= 2 &&
          options.multihopEnabled !== false &&
          (options.multihopEnabled === true || !hasExplicitLegacyEntityPprTuning);
        if (graphMode === "bfs") {
          hits = bfsHits;
        } else if (useEntityPpr) {
          // When rerank succeeded, entity-ppr must expand/rank from the
          // reranked seeds rather than the pre-rerank baseline BM25 list.
          const graphSeeds =
            entityPprBm25Seeds && !rerankSucceeded ? entityPprBaselineSeeds : seeds;
          let multihopHits: GraphSearchHit[] | null = null;
          if (useMultihop) {
            try {
              // Page -> entity mention projection reused from the in-memory
              // typed graph (no schema change); used by recognition scoring.
              const mentionEntitiesByPage = new Map<string, Set<string>>();
              try {
                pg.entityDigraph.forEachEdge((_edge, attrs, source, target) => {
                  if (String(attrs.kind ?? "") !== "mention") return;
                  if (!isEntityNodeId(target)) return;
                  let set = mentionEntitiesByPage.get(source);
                  if (!set) {
                    set = new Set();
                    mentionEntitiesByPage.set(source, set);
                  }
                  set.add(target);
                });
              } catch {
                /* mention projection is optional; scoring degrades to graph features */
              }
              const candidateHits = multiHopSearch({
                seeds: graphSeeds.map((s) => ({ id: s.id, score: s.score })),
                outAdj: pg.outAdj,
                inDegree: (id) => pg.inAdj.get(id)?.size ?? 0,
                outDegree: (id) => pg.outAdj.get(id)?.size ?? 0,
                getPage: (id) => {
                  const meta = metaById.get(id);
                  return meta
                    ? {
                        id: meta.id,
                        title: meta.title,
                        type: meta.type,
                        snippet: meta.snippet,
                        relPath: meta.relPath,
                      }
                    : undefined;
                },
                getMentionEntities: (id) => mentionEntitiesByPage.get(id),
                limit: finalLimit,
                minScore,
                seedK: options.multihopSeedK ?? 20,
                maxHop: hop,
                structuralFilter: options.multihopStructuralFilter ?? true,
                weights: options.multihopWeights,
              });
              if (candidateHits.length > 0) multihopHits = candidateHits;
            } catch (err) {
              log.warn("multi-hop 检索失败，降级 legacy entity-ppr", {
                name,
                error: String(err),
              });
            }
          }
          if (multihopHits && multihopHits.length > 0) {
            hits = multihopHits;
            // Hybrid-safe gate uses this order when rerank is configured.
            entityPprRankOrder = hits.map((h) => h.id);
          } else {
          const entityBfsHits =
            graphSeeds === seeds
              ? bfsHits
              : graphMultiHopSearch(pg.graph, graphSeeds, bfsOpts).slice(0, finalLimit);
          const structuralPageIds = new Set<string>();
          if (entityPprStructuralFilter) {
            for (const m of metaById.values()) {
              if (isEntityPprStructuralPage(m)) structuralPageIds.add(m.id);
            }
          }
          const pagePprHits = entityPprStructuralFilter
            ? pagePprForQuery(
                false,
                finalLimit + structuralPageIds.size + 2,
                graphSeeds,
                entityBfsHits,
              ).filter((h) => !structuralPageIds.has(h.id))
            : pagePprForQuery(false, finalLimit, graphSeeds, entityBfsHits);
          const visiblePageIds = new Set<string>();
          for (const m of metaById.values()) if (!HIDDEN_TYPES.has(m.type)) visiblePageIds.add(m.id);
          const vectorSeedHits: EntityVectorSeedHit[] = [];
          if (entityPprVectorSeedWeight > 0 && embeddingCfg && queryVec && queryVec.length > 0) {
            let sidecar = null;
            try {
              const currentInputs = collectEntityVectorInputs(
                [...metaById.values()],
                readEntityEdges(db),
                { enrich: embeddingCfg.entityVectorEnrich !== false },
              );
              const expectedSignature = entityVectorSignature(currentInputs);
              sidecar = readEntityVectors(state.path, {
                model: embeddingCfg.model,
                dimensions: queryVec.length,
                signature: expectedSignature,
              });
            } catch {
              sidecar = null;
            }
            if (sidecar) {
              for (const { entry, score } of rankEntityVectors(
                sidecar.entries,
                queryVec,
                entityPprSeedTopK,
              )) {
                vectorSeedHits.push({
                  kind: entry.kind,
                  nodeId: entry.nodeId,
                  ...(entry.relatedNodeId ? { relatedNodeId: entry.relatedNodeId } : {}),
                  score,
                });
              }
            }
          }
          // Lexical entity-name hits keep entity-ppr functional without any
          // embedding config/sidecar; vector seeds have an independent weight
          // (default 0, off) so they can be tuned after enriched sidecar eval.
          const lexicalSeedHits = matchEntityNodesByQuery(pg.entityDigraph, query, {
            tokens,
            topK: entityPprSeedTopK,
          });
          const seedBase = entityPprStructuralFilter
            ? graphSeeds.filter((s) => !structuralPageIds.has(s.id))
            : graphSeeds;
          const fusedSeeds = fuseEntityVectorSeeds(seedBase, lexicalSeedHits, {
            topK: entityPprSeedTopK,
            weight: entityPprSeedWeight,
            pageWeight: entityPprPageSeedWeight,
            extraHits: vectorSeedHits,
            extraWeight: entityPprVectorSeedWeight,
          });
          const entityPprSeeds = entityPprStructuralFilter
            ? fusedSeeds.filter((s) => !structuralPageIds.has(s.id))
            : fusedSeeds;
          const entityHitsRaw = entityPprSearch(pg.entityDigraph, entityPprSeeds, {
            ...bfsOpts,
            damping: 0.85,
            fallbackGraph: pg.graph,
            pageIds: visiblePageIds,
            noFallback: true,
          });
          const entityHits = entityPprStructuralFilter
            ? entityHitsRaw.filter((h) => !structuralPageIds.has(h.id))
            : entityHitsRaw;
          // Optional depth-1 boost for pages adjacent to query-matched entity
          // nodes (default off; configurable for 246 matrix experiments).
          let depth1BoostIds: Set<string> | undefined;
          if (entityPprDepth1Boost) {
            const queryEntityIds = new Set<string>();
            for (const h of lexicalSeedHits) {
              if (isEntityNodeId(h.nodeId)) queryEntityIds.add(h.nodeId);
            }
            for (const h of vectorSeedHits) {
              if (isEntityNodeId(h.nodeId)) queryEntityIds.add(h.nodeId);
              if (h.relatedNodeId && isEntityNodeId(h.relatedNodeId)) {
                queryEntityIds.add(h.relatedNodeId);
              }
            }
            const depth1PageIds = collectEntityDepth1Pages(
              pg.entityDigraph,
              queryEntityIds,
              visiblePageIds,
            );
            for (const id of structuralPageIds) depth1PageIds.delete(id);
            if (depth1PageIds.size > 0) depth1BoostIds = depth1PageIds;
          }
          // Rank entity-PPR discoveries into top-K while page-PPR remains the
          // fallback whenever the entity graph yields nothing. Seed decay
          // scales frozen hop=0 page seeds before fusion so entity-bridge
          // depth-1/2 discoveries can enter top-K.
          const effectiveSeedDecay = Math.max(entityPprSeedDecay, entityPprSeedFloor);
          const decaySeedHit = (h: GraphSearchHit): GraphSearchHit =>
            h.hop === 0 && effectiveSeedDecay !== 1
              ? { ...h, score: h.score * effectiveSeedDecay }
              : h;
          const scaleHit = (h: GraphSearchHit, scale: number): GraphSearchHit =>
            scale === 1 ? h : { ...h, score: h.score * scale };
          const pagePprForFusion =
            entityPprSeedDecay === 1 ? pagePprHits : pagePprHits.map(decaySeedHit);
          const entityHitsForFusion =
            entityPprSeedDecay === 1 ? entityHits : entityHits.map(decaySeedHit);
          const pagePprScaled =
            entityPprPageScale === 1
              ? pagePprForFusion
              : pagePprForFusion.map((h) => scaleHit(h, entityPprPageScale));
          const entityHitsScaled =
            entityPprEntityScale === 1
              ? entityHitsForFusion
              : entityHitsForFusion.map((h) => scaleHit(h, entityPprEntityScale));
          const entityPprRerankActive =
            entityPprRerank && graphMode === "entity-ppr" && rerankCfg !== null;
          const entityFusionLimit = entityPprRerankActive
            ? Math.max(finalLimit, entityPprRerankCandidates)
            : finalLimit;
          hits = fuseEntityPprRanked(pagePprScaled, entityHitsScaled, entityFusionLimit, {
            seedOrder: graphSeeds.map((s) => s.id),
            ...(depth1BoostIds ? { depth1BoostIds } : {}),
          });
          entityPprRankOrder = [
            ...entityHitsForFusion.map((h) => h.id),
            ...hits.map((h) => h.id),
          ];
          if (entityPprStructuralFilter) {
            // Structural pages were filtered out; backfill freed slots from BFS
            // and the original seed order (never re-adding structural pages).
            if (hits.length < finalLimit) {
              const seen = new Set(hits.map((h) => h.id));
              for (const h of entityBfsHits) {
                if (hits.length >= finalLimit) break;
                if (seen.has(h.id) || structuralPageIds.has(h.id)) continue;
                seen.add(h.id);
                hits.push(h);
              }
              for (const seed of graphSeeds) {
                if (hits.length >= finalLimit) break;
                if (seen.has(seed.id) || structuralPageIds.has(seed.id)) continue;
                seen.add(seed.id);
                hits.push({ id: seed.id, score: seed.score * entityPprSeedDecay, hop: 0 });
              }
            }
          }
          if (entityPprRerankActive && rerankCfg && hits.length > 1) {
            const candidateLimit = Math.max(
              1,
              Math.min(entityPprRerankCandidates, hits.length),
            );
            if (candidateLimit > 1) {
              const rerankStarted = performance.now();
              try {
                const rerankChunks = loadRerankChunks(
                  hits.slice(0, candidateLimit).map((h) => h.id),
                );
                const docOf = rerankDocumentOf(rerankChunks);
                const reranked = await rerankHits(
                  { ...rerankCfg, topN: candidateLimit },
                  query,
                  hits,
                  (h) => docOf(h.id),
                );
                if (reranked.reranked) {
                  // Hybrid-safe gate ranks frozen baseline top5 by this order.
                  entityPprRankOrder = reranked.hits.map((h) => h.id);
                  hits = reranked.hits.slice(0, finalLimit);
                  rerankSucceeded = true;
                }
              } catch {
                /* fall back to original fusion order */
              }
              rerankMs += performance.now() - rerankStarted;
            }
          }
          if (entityPprRerankActive && hits.length > finalLimit) {
            hits = hits.slice(0, finalLimit);
          }
          if (hits.length === 0) {
            hits = entityPprStructuralFilter
              ? entityBfsHits.filter((h) => !structuralPageIds.has(h.id))
              : entityBfsHits;
          }
          }
        } else {
          hits = pagePprForQuery(graphMode === "ppr-pure");
        }
      } catch (err) {
        log.warn("图扩展失败，降级为直接命中", { name, error: String(err) });
        hits = [];
      }
      // PPR failure/empty graph → pure text retrieval (phase-1 behaviour).
      if (hits.length === 0) {
        hits = seeds.slice(0, finalLimit).map((s) => ({ id: s.id, score: s.score, hop: 0 }));
      }
    }
    // Hybrid-safe rerank (env LLM_RERANK_HYBRID_SAFE, default true): when
    // hybrid fusion + rerank succeed, a high-confidence baseline keeps its
    // top-5 page set intact and only reorders those five; a low-confidence
    // baseline (top1 score below gate) may take the full reranked/entity order.
    if (
      rerankSucceeded &&
      isHybrid &&
      rerankHybridSafe &&
      baselineTop5.length > 0 &&
      baselineTop1Score >= rerankHybridGateScore &&
      hits.length > 0
    ) {
      // When entity-ppr is active, its final order (computed from the already
      // reranked seeds) dominates the frozen reorder so the two passes do not
      // fight / double-rerank each other.
      const entityHopSafe =
        graphMode === "entity-ppr" && hop > 0 && entityPprRankOrder !== null;
      const orderIds = entityHopSafe ? entityPprRankOrder! : rerankOrderIds;
      const rankMap = new Map<string, number>();
      orderIds.forEach((id, index) => {
        if (!rankMap.has(id)) rankMap.set(id, index);
      });
      const freezeIds = baselineTop5.slice(0, Math.min(5, finalLimit)).map((s) => s.id);
      const baselineById = new Map(baselineTop5.map((s) => [s.id, s]));
      const hitById = new Map(hits.map((h) => [h.id, h]));
      const sortedFrozenIds = [...freezeIds].sort((a, b) => {
        const ra = rankMap.get(a) ?? Number.MAX_SAFE_INTEGER;
        const rb = rankMap.get(b) ?? Number.MAX_SAFE_INTEGER;
        return ra - rb || freezeIds.indexOf(a) - freezeIds.indexOf(b);
      });
      const frozenHits: GraphSearchHit[] = [];
      for (const id of sortedFrozenIds) {
        const existing = hitById.get(id);
        if (existing) {
          frozenHits.push(existing);
        } else {
          const base = baselineById.get(id);
          if (base) frozenHits.push({ id, score: base.score, hop: 0 });
        }
      }
      const combined: GraphSearchHit[] = [];
      const seen = new Set<string>();
      for (const h of [...frozenHits, ...hits]) {
        if (seen.has(h.id)) continue;
        seen.add(h.id);
        combined.push(h);
      }
      const scorePool = combined.map((h) => h.score).sort((a, b) => b - a);
      hits = combined
        .slice(0, Math.max(finalLimit, frozenHits.length))
        .map((h, index) => ({ ...h, score: scorePool[index] ?? h.score }));
    }

    if (
      entityPprStructuralFilter &&
      graphMode === "entity-ppr" &&
      hits.length > 0
    ) {
      hits = hits.filter((h) => !isEntityPprStructuralPage(metaById.get(h.id)));
    }

    // ── Evidence from source chunks (phase 1) ──
    const evidenceStarted = performance.now();
    const resultPageIds = hits.map((h) => h.id);
    let chunkRows: PageChunkRow[] = [];
    try {
      chunkRows = readPageChunks(db, resultPageIds);
    } catch (err) {
      log.warn("读取 source_chunk 失败，结果不带 evidence", { name, error: String(err) });
    }
    const chunksByPage = new Map<string, ChunkDoc[]>();
    for (const row of chunkRows) {
      const list = chunksByPage.get(row.page_id);
      const doc: ChunkDoc = {
        page_id: row.page_id,
        source_file: row.source_file,
        chunk_index: row.chunk_index,
        start_line: row.start_line,
        end_line: row.end_line,
        text: row.text,
      };
      if (list) list.push(doc);
      else chunksByPage.set(row.page_id, [doc]);
    }
    let vectorsByKey: Map<string, Float32Array> | undefined;
    if (queryVec && vectorRows) {
      try {
        vectorsByKey = new Map();
        for (const row of vectorRows) {
          vectorsByKey.set(chunkKey(row), blobToVector(row.vec));
        }
      } catch (err) {
        log.warn("chunk 向量解码失败，evidence 降级为词面匹配", { name, error: String(err) });
        vectorsByKey = undefined;
      }
    }

    const results: SearchResult[] = [];
    const resultIds: string[] = [];
    for (const hit of hits) {
      const meta = metaById.get(hit.id);
      if (!meta) continue;
      let evidence: ReturnType<typeof pickEvidence> = [];
      try {
        evidence = pickEvidence(chunksByPage.get(meta.id) ?? [], tokens, {
          queryVec,
          vectors: vectorsByKey,
          maxPerPage: 3,
        });
      } catch (err) {
        log.debug("evidence 生成失败，回退页面摘要", { name, page: meta.id, error: String(err) });
      }
      const result: SearchResult = {
        path: meta.relPath,
        title: meta.title,
        // Prefer the matched source fragment; fall back to the static page summary.
        snippet: evidence[0]?.quote ?? meta.snippet,
        score: hit.score,
        type: meta.type,
        hop: hit.hop,
        related: buildRelated(meta.id, pg, metaById),
      };
      if (hit.hop > 0 && hit.via) result.via = hit.via;
      if (evidence.length > 0) result.evidence = evidence;
      results.push(result);
      resultIds.push(meta.id);
    }

    const links = buildResultLinks(resultIds, pg, metaById);
    const response: SearchResponse = { results, links, count: results.length };
    if (options.debugTimings) {
      response.timings = {
        embeddingMs,
        vectorMs,
        graphMs,
        evidenceMs: performance.now() - evidenceStarted,
        totalMs: performance.now() - searchStarted,
        ...(rewriteMs > 0 ? { rewriteMs } : {}),
        ...(rerankMs > 0 ? { rerankMs } : {}),
      };
    }
    return response;
  }

  loadState();
  // 启动时恢复 BM25 搜索索引（重建每个 ready wiki 的 index.db / pagesMap / searchEngines）。
  // loadState 只恢复元数据（sources map）；索引数据虽持久，但为对齐磁盘正文并避免
  // search / pages / graph 在重启后返回空，仍从磁盘扫描重建一次。
  log.info("Restoring wiki indexes", { count: sources.size });
  let restored = 0;
  let failed = 0;
  for (const [name, state] of sources.entries()) {
    if (state.status !== "ready") {
      log.debug("Skip non-ready wiki source", { name, status: state.status });
      continue;
    }
    const wikiDir = join(state.path, "wiki");
    if (!existsSync(wikiDir)) {
      log.warn("Wiki dir missing on disk; mark error and skip restore", { name, path: state.path });
      state.status = "error";
      state.error = `wiki dir not found: ${wikiDir}`;
      failed++;
      continue;
    }
    try {
      const pages = scanWikiDir(state.path);
      // Startup is a *verification*, not a rebuild: index.db is persistent and
      // schema-versioned. Only rewrite when pages/sources/schema actually changed.
      initIndexDb(state.path);
      if (indexSignatureCurrent(name, pages)) {
        restored++;
        log.info("Verified wiki index (no rewrite)", { name, pageCount: pages.length });
        continue;
      }
      // Signature mismatch: rebuild derived tables too, otherwise stale chunk
      // evidence/vectors for changed pages could be paired with the new index.
      // Lazy ensureEvidence() re-chunks from disk on the next search.
      state.graphStats = rebuildIndex(name, pages, { rebuildChunks: true });
      restored++;
      log.info("Restored wiki index (rebuilt)", { name, pageCount: pages.length });
    } catch (err) {
      failed++;
      log.error("Failed to restore wiki index", { name, error: err instanceof Error ? err.message : String(err) });
      state.status = "error";
      state.error = err instanceof Error ? err.message : String(err);
    }
  }
  log.info("Wiki restore complete", { restored, failed, total: sources.size });

  function register(config: WikiSourceConfig): WikiSourceState {
    const existing = sources.get(config.name);
    if (existing) return existing;
    const state: WikiSourceState = { name: config.name, path: config.path, status: "scanning" };
    sources.set(config.name, state);
    try {
      const pages = scanWikiDir(config.path);
      state.graphStats = rebuildIndex(config.name, pages);
      state.status = "ready"; state.pageCount = pages.length; state.lastSyncAt = new Date().toISOString();
    } catch (err) { state.status = "error"; state.error = String(err); }
    persist();
    return state;
  }

  function sync(name: string): WikiSourceState {
    const state = sources.get(name);
    if (!state) throw new Error(`Not found: ${name}`);
    state.status = "scanning";
    const t0 = Date.now();
    try {
      const pages = scanWikiDir(state.path);
      state.graphStats = rebuildIndex(name, pages, { rebuildChunks: true });
      // sync cleared page_chunk/chunk_vec; allow lazy ensureEvidence to run
      // again on the next search instead of being suppressed by the per-process
      // dedupe cache.
      for (const key of evidenceAttempted) {
        if (key.startsWith(`${name}\u0000`)) evidenceAttempted.delete(key);
      }
      state.status = "ready"; state.pageCount = pages.length; state.lastSyncAt = new Date().toISOString(); state.error = undefined;
      log.info("sync 完成（索引已重建）", { name, pageCount: pages.length, ms: Date.now() - t0 });
    } catch (err) {
      state.status = "error"; state.error = String(err);
      log.error("sync 失败", { name, path: state.path, error: String(err) });
    }
    persist();
    return state;
  }

  function init(config: WikiSourceConfig): WikiSourceState {
    initWikiProject(config.path);
    return register(config);
  }

  async function ingestInternal(name: string, llmConfig: any, opts?: IngestExecOptions): Promise<any[]> {
    const state = sources.get(name);
    if (!state) throw new Error(`Not found: ${name}`);
    const projectPath = state.path;
    initIndexDb(projectPath); // 确保 index.db 存在（register 通常已建，幂等）

    // 读上次 source 状态（增量判断基线）——须在抽取前读取。
    let oldStates = new Map<string, { sha256: string; status: SourceStatus }>();
    try {
      oldStates = readSourceStates(getReadDb(name, projectPath));
    } catch {
      /* 库刚建 / 无 source 行 → 全部视为新增 */
    }

    // Fast path before extraction: all sources unchanged AND the persisted index
    // matches disk → skip LLM, chunk/vector/edge recomputation and index rewrite.
    try {
      const sourcesDir = join(projectPath, "raw", "sources");
      if (oldStates.size > 0 && existsSync(sourcesDir)) {
        const disk = findSourceFiles(sourcesDir).map((abs) => {
          const bytes = readFileSync(abs);
          return {
            filename: relative(sourcesDir, abs).replace(/\\/g, "/"),
            sha256: sha256Bytes(bytes),
          };
        });
        const cls = classifySources(disk, oldStates);
        const pagesNow = scanWikiDir(projectPath);
        if (cls.toIngest.length === 0 && cls.deleted.length === 0 && indexSignatureCurrent(name, pagesNow)) {
          log.info("ingest 增量跳过：未变源，跳过抽取与索引重写", {
            name,
            skipped: cls.skipped.length,
            pageCount: pagesNow.length,
          });
          state.status = "ready";
          state.pageCount = pagesNow.length;
          state.lastSyncAt = new Date().toISOString();
          state.error = undefined;
          persist();
          return [];
        }
      }
    } catch (err) {
      // A failed pre-check must never block the normal ingest path.
      log.debug("ingest 增量预检失败，继续完整流程", { error: String(err) });
    }

    const outcome = await withSpan("wiki-ingest", async (span) => {
      span.setAttribute("wiki.name", name);
      return runIngestIncremental(
        projectPath,
        oldStates,
        llmConfig,
        opts?.onProgress,
        opts?.globalLlmLimit,
        opts?.llm,
      );
    });

    // 重建索引 + 登记 source 状态 + 删已删源行：**同一写事务**（设计 003 §3.6 step 6，强一致）。
    state.status = "scanning";
    const t0 = Date.now();
    try {
      const pages = scanWikiDir(projectPath);
      const sourceFiles = listSourceFileNames(projectPath);

      // Phase-3 incremental fast path: nothing changed → verify, don't rewrite.
      if (
        outcome.processed.length === 0 &&
        outcome.deletedSources.length === 0 &&
        indexSignatureCurrent(name, pages)
      ) {
        log.info("ingest 增量跳过：未变源，索引/证据/向量均未重算", {
          name,
          pageCount: pages.length,
        });
        state.status = "ready";
        state.pageCount = pages.length;
        state.lastSyncAt = new Date().toISOString();
        state.error = undefined;
        persist();
        return outcome.results;
      }

// Chunk evidence + embeddings for successfully re-extracted/merged sources
      // only. Failed sources (extraction failure or all-merge-failed) keep their
      // previous pages/evidence instead of being invalidated.
      const { chunks, extractions, invalidateSources } = selectIngestArtifacts(outcome);
      const artifacts = await prepareChunkArtifacts(pages, chunks, opts?.embedding);
      // Regenerate typed edges (including synthetic `entity:` edges) from this
      // run's extraction so incremental ingest never loses backfilled synthetic
      // edges for changed sources. Default search still uses page→page edges.
      const entityEdges = buildEntityGraphEdges(pages, extractions);

      const stats = withWriteDb(projectPath, (db) => {
        const s = writeIndex(db, pages, {
          sourceChunks: artifacts.sourceChunks,
          links: artifacts.links,
          vectors: artifacts.vectors,
          entityEdges,
          invalidateSources,
          sourceFiles,
          buildSignature: computeIndexSignature(pages, sourceFiles),
          embeddingModel: opts?.embedding?.model,
        });
        for (const p of outcome.processed) recordSourceIngestResult(db, p);
        if (outcome.deletedSources.length > 0) deleteSources(db, outcome.deletedSources);
        return s;
      });
      state.graphStats = stats;
      reportGraphStats(name, stats);
      invalidateReadModel(name);
      evictWikiDb(name); // 丢弃可能持旧快照的读连接
      await refreshEntityVectorSidecar(name, pages, opts?.embedding);

      const attempted = outcome.processed.length;
      const failed = outcome.processed.filter((p) => !p.ok);
      if (attempted > 0 && failed.length === attempted) {
        const first = failed[0];
        throw new Error(
          `all source documents failed to ingest${first ? `; first failure: ${first.filename}: ${first.error ?? "unknown"}` : ""}`,
        );
      }

      state.status = "ready";
      state.pageCount = pages.length;
      state.lastSyncAt = new Date().toISOString();
      state.error = undefined;
      log.info("ingest 完成（增量抽取 + 索引/源状态同事务重建）", {
        name,
        pageCount: pages.length,
        extracted: outcome.processed.length,
        failed: failed.length,
        ms: Date.now() - t0,
      });
    } catch (err) {
      state.status = "error";
      state.error = String(err);
      log.error("ingest 失败", { name, path: projectPath, error: String(err) });
      persist();
      throw err;
    }
    persist();
    return outcome.results;
  }

  /** Rebuild all derived index data from disk without calling the LLM. */
  async function reindexInternal(
    name: string,
    embedding?: EmbeddingConfig | null,
  ): Promise<WikiGraphStats> {
    const state = sources.get(name);
    if (!state) throw new Error(`Not found: ${name}`);
    initIndexDb(state.path);
    const pages = scanWikiDir(state.path);
    // Re-chunk every source from disk (no LLM) and optionally embed.
    const chunks = await collectChunksFromDisk(state.path, pages);
    const artifacts = await prepareChunkArtifacts(pages, chunks, embedding);
    const stats = rebuildIndex(name, pages, {
      sourceChunks: artifacts.sourceChunks,
      links: artifacts.links,
      vectors: artifacts.vectors,
      rebuildChunks: true,
      embeddingModel: embedding?.model,
    });
    await refreshEntityVectorSidecar(name, pages, embedding);
    state.graphStats = stats;
    state.pageCount = pages.length;
    state.lastSyncAt = new Date().toISOString();
    persist();
    return stats;
  }


  async function backfillEntityGraphInternal(
    name: string,
    llmConfig: any,
    opts?: {
      force?: boolean;
      llm?: LlmClient;
      onProgress?: ProgressFn;
      timeoutMs?: number;
      embedding?: EmbeddingConfig | null;
    },
  ): Promise<BackfillEntityResult> {
    const state = sources.get(name);
    if (!state) throw new Error(`Not found: ${name}`);
    initIndexDb(state.path);
    const sourcesDir = join(state.path, "raw", "sources");
    const sourceNames = listSourceFileNames(state.path);
    const sourceSet = new Set(sourceNames);
    const pages = scanWikiDir(state.path);
    const visiblePageIds = new Set(pages.filter((p) => !HIDDEN_TYPES.has(p.type)).map((p) => p.id));
    const prune = (db: Parameters<typeof pruneEntityEdges>[0], invalidateSources: Set<string>): void => {
      // Entity backfill must never touch source_chunk/page_chunk_link/chunk_vec.
      pruneEntityEdges(db, {
        pageIds: visiblePageIds,
        sourceFiles: sourceSet,
        invalidateSources,
        syntheticOnly: true,
      });
    };
    // Sources that already contributed synthetic entity edges are skipped unless force.
    const existingSynthetic = new Set<string>();
    if (!opts?.force) {
      try {
        const db = getReadDb(name, state.path);
        for (const e of readEntityEdges(db)) {
          if (isEntityNodeId(e.source_id) || isEntityNodeId(e.target_id)) {
            existingSynthetic.add(e.source_file);
          }
        }
      } catch {
        /* unreadable entity_edge table → treat all as missing */
      }
    }
    const existingPages = pages.map((p) => ({
      relPath: p.relPath,
      title: p.title,
      type: p.type,
      description: p.description ?? "",
    }));
    const pending = sourceNames.filter((s) => opts?.force || !existingSynthetic.has(s));
    const result: BackfillEntityResult = {
      totalSources: sourceNames.length,
      processedSources: 0,
      skippedSources: sourceNames.length - pending.length,
      failedSources: [],
      edgesWritten: 0,
      entityVectors: { entries: 0, skipped: false, reason: "not-run" },
    };
    const embeddingCfg =
      opts?.embedding !== undefined
        ? opts.embedding
        : embeddingFromLlmConfig(llmConfig as LlmConfig | null | undefined);
    if (pending.length === 0) {
      // Even when nothing is left to extract, prune stale entity edges (e.g.
      // after a source file was deleted) before returning early.
      let edgesForVectors: EntityEdgeRow[] = [];
      withWriteDb(state.path, (db) => {
        prune(db, new Set());
        edgesForVectors = readEntityEdges(db);
      });
      invalidateReadModel(name);
      result.entityVectors = await refreshEntityVectorSidecar(name, pages, embeddingCfg, edgesForVectors, {
        force: opts?.force === true,
      });
      return result;
    }
    const clampedTimeoutMs =
      opts?.timeoutMs === undefined
        ? undefined
        : Math.min(MAX_BACKFILL_TIMEOUT_MS, Math.max(1, Math.floor(opts.timeoutMs)));
    const limit = pLimit(Math.max(1, Math.min(4, getIngestConcurrency())));
    const allExtractions: ChunkExtraction[] = [];
    const succeeded: string[] = [];
    let done = 0;
    await Promise.all(
      pending.map((src) =>
        limit(async () => {
          const abs = join(sourcesDir, src);
          try {
            const ex = await extractSourceEntities(state.path, abs, llmConfig ?? {}, existingPages, {
              llm: opts?.llm,
              sourceName: src,
              timeoutMs: clampedTimeoutMs,
            });
            allExtractions.push(...ex);
            succeeded.push(src);
          } catch (err) {
            result.failedSources.push({ source: src, error: String(err) });
          } finally {
            done += 1;
            opts?.onProgress?.({
              phase: "indexing",
              total: pending.length,
              completed: done,
              failed: result.failedSources.length,
              skipped: result.skippedSources,
              percent: Math.round((done / Math.max(1, pending.length)) * 100),
            });
          }
        }),
      ),
    );
    const okSet = new Set(succeeded);
    // Only persist edges belonging to newly processed sources (idempotent INSERT OR REPLACE).
    // Mention edges are attributed to the page's own source, which may differ
    // from the extraction source, so keep them when that source still exists.
    const newEdges = buildEntityGraphEdges(pages, allExtractions).filter(
      (e) =>
        (isEntityNodeId(e.source_id) || isEntityNodeId(e.target_id)) &&
        (okSet.has(e.source_file) || (e.kind === "mention" && sourceSet.has(e.source_file))),
    );
    // Always prune, even when every pending source failed: deleted sources'
    // stale edges must go, while failed sources stay in sourceSet and keep their rows.
    let edgesForVectors: EntityEdgeRow[] = [];
    withWriteDb(state.path, (db) => {
      prune(db, okSet);
      if (newEdges.length > 0) writeEntityEdges(db, newEdges);
      edgesForVectors = readEntityEdges(db);
    });
    invalidateReadModel(name);
    result.entityVectors = await refreshEntityVectorSidecar(name, pages, embeddingCfg, edgesForVectors, {
      force: opts?.force === true,
    });
    result.processedSources = succeeded.length;
    result.edgesWritten = newEdges.length;
    return result;
  }

  const evidenceInFlight = new Map<string, Promise<EvidenceBackfillResult>>();
  const evidenceAttempted = new Set<string>();

  async function ensureEvidenceInternal(
    name: string,
    embedding?: EmbeddingConfig | null,
  ): Promise<EvidenceBackfillResult> {
    const state = sources.get(name);
    if (!state) return { backfilled: false, pages: 0, chunks: 0, vectors: 0, reason: "error" };
    const sourceFiles = listSourceFileNames(state.path);
    if (sourceFiles.length === 0) {
      return { backfilled: false, pages: 0, chunks: 0, vectors: 0, reason: "no-sources" };
    }
    let chunkCount = 0;
    let vecCount = 0;
    try {
      const db = getReadDb(name, state.path);
      chunkCount = (db.prepare("SELECT COUNT(*) AS n FROM source_chunk").get() as { n: number }).n;
      vecCount = (db.prepare("SELECT COUNT(*) AS n FROM chunk_vec").get() as { n: number }).n;
    } catch {
      /* missing/old index.db → backfill creates the tables via reindex */
    }
    const needVectors = !!embedding && vecCount < chunkCount;
    if (chunkCount > 0 && !needVectors) {
      return {
        backfilled: false,
        pages: state.pageCount ?? 0,
        chunks: chunkCount,
        vectors: vecCount,
        reason: "already-present",
      };
    }
    try {
      const stats = await reindexInternal(name, embedding);
      let chunks = 0;
      let vectors = 0;
      try {
        const db = getReadDb(name, state.path);
        chunks = (db.prepare("SELECT COUNT(*) AS n FROM source_chunk").get() as { n: number }).n;
        vectors = (db.prepare("SELECT COUNT(*) AS n FROM chunk_vec").get() as { n: number }).n;
      } catch {
        /* best-effort counters */
      }
      log.info("evidence 回填完成（不调 LLM）", { name, pages: stats.pages, chunks, vectors });
      return { backfilled: true, pages: stats.pages, chunks, vectors };
    } catch (err) {
      log.warn("evidence 回填失败（检索仍可用，仅缺 evidence/向量）", { name, error: String(err) });
      return {
        backfilled: false,
        pages: state.pageCount ?? 0,
        chunks: chunkCount,
        vectors: vecCount,
        reason: "error",
      };
    }
  }

  function ensureEvidence(
    name: string,
    embedding?: EmbeddingConfig | null,
  ): Promise<EvidenceBackfillResult> {
    const running = evidenceInFlight.get(name);
    if (running) return running;
    const job = ensureEvidenceInternal(name, embedding).finally(() => evidenceInFlight.delete(name));
    evidenceInFlight.set(name, job);
    return job;
  }

  async function ingest(name: string, llmConfig: any, opts?: IngestExecOptions): Promise<any[]> {
    acquireOperation(name, "ingest");
    try {
      return await ingestInternal(name, llmConfig, opts);
    } finally {
      releaseOperation(name, "ingest");
    }
  }

  async function backfillEntityGraph(
    name: string,
    llmConfig: any,
    opts?: {
      force?: boolean;
      llm?: LlmClient;
      onProgress?: ProgressFn;
      timeoutMs?: number;
      embedding?: EmbeddingConfig | null;
    },
  ): Promise<BackfillEntityResult> {
    acquireOperation(name, "backfill");
    try {
      return await backfillEntityGraphInternal(name, llmConfig, opts);
    } finally {
      releaseOperation(name, "backfill");
    }
  }

  return {
    register, sync, init, ingest,
    isOperationBusy: (name) => activeOperations.has(name),
    getActiveOperation: (name) => activeOperations.get(name) ?? null,
    reindex: reindexInternal,
    ensureEvidence,
    get: (name) => sources.get(name),
    list: () => [...sources.values()],
    remove: (name) => {
      const state = sources.get(name);
      sources.delete(name);
      invalidateReadModel(name);
      // 先关读连接（内部 checkpoint+close），目录 rmSync 由调用方（wiki-service/route）负责。
      evictWikiDb(name);
      if (state) { /* index.db 随目录删除一并清理 */ }
      persist();
    },
    search: (name, query, limit, options) => searchInternal(name, query, limit ?? DEFAULT_LIMIT, options ?? {}),
    backfillEntityGraph,
    graph: (name) => {
      const state = sources.get(name);
      if (!state) return { nodes: [], edges: [], communities: [] };
      try {
        const db = getReadDb(name, state.path);
        const { pg } = loadReadModel(db);
        populateCommunities(pg);
        return state.graphStats ? { ...pg.view, stats: state.graphStats } : pg.view;
      } catch {
        return { nodes: [], edges: [], communities: [] };
      }
    },
    readPage: (name, relPath) => {
      const state = sources.get(name);
      if (!state) return null;

      // 支持 raw/ 前缀：直接从项目根读取
      if (relPath.startsWith("raw/")) {
        const fullPath = join(state.path, relPath);
        if (!fullPath.startsWith(join(state.path, "raw"))) return null; // 防路径穿越
        try { return readFileSync(fullPath, "utf-8"); } catch {}
        if (!relPath.endsWith(".md")) {
          try { return readFileSync(fullPath + ".md", "utf-8"); } catch {}
        }
        return null;
      }

      // 支持多种格式：
      //   "wiki/concepts/l0-录入.md" → 完整 relPath
      //   "concepts/l0-录入.md"      → 去掉 wiki/ 前缀
      //   "concepts/l0-录入"         → id 格式（不带 .md）
      const cleanPath = relPath.replace(/^wiki\//, "");
      const base = join(state.path, "wiki");
      let fullPath = join(base, cleanPath);
      if (!fullPath.startsWith(base)) return null;
      // 先直接尝试，再补 .md
      try { return readFileSync(fullPath, "utf-8"); } catch {}
      if (!cleanPath.endsWith(".md")) {
        try { return readFileSync(fullPath + ".md", "utf-8"); } catch {}
      }
      return null;
    },
    getPages: (name) => {
      const state = sources.get(name);
      if (!state) return [];
      try { return scanWikiDir(state.path); } catch { return []; }
    },
  };
}