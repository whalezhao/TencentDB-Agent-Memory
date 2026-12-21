/**
 * Wiki 类型定义
 */

export interface FileNode {
  name: string;
  path: string;
  is_dir: boolean;
  children?: FileNode[];
}

export interface WikiPage {
  id: string;
  title: string;
  type: string;
  path: string;       // 绝对路径
  relPath: string;    // wiki/ 相对路径
  content: string;
  sources: string[];
  links: string[];    // outbound [[wikilinks]]
  /** Optional frontmatter `description` — used as snippet fallback for graph-expanded hits. */
  description?: string;
}

export interface GraphNode {
  id: string;
  label: string;
  type: string;
  path: string;
  linkCount: number;
  community: number;
}

export interface GraphEdge {
  source: string;
  target: string;
  weight: number;
  /** Typed entity edge label (phase 2); absent for plain [[wikilink]] edges. */
  label?: string;
  /** Coarse edge kind, e.g. "wikilink" | "uses" | "part_of". */
  kind?: string;
}

export interface CommunityInfo {
  id: number;
  nodeCount: number;
  cohesion: number;
  topNodes: string[];
}

/** 图质量统计（索引重建时计算，随 wiki 状态持久化）。 */
export interface WikiGraphStats {
  pages: number;
  edges: number;
  /** 无法解析到任何页面的 [[wikilink]] 出现次数。 */
  brokenLinks: number;
  /** 无任何有效入边/出边的内容页数量。 */
  orphanPages: number;
}

export interface RelatedPage {
  title: string;
  path: string;
  type: string;
  direction: "out" | "in" | "both";
}

export interface ResultLink {
  source: string;
  target: string;
  weight: number;
}

/** Source-level evidence for a hit: original file + 1-based line range + quote. */
export interface SearchEvidence {
  /** Source file (relative to raw/sources/), e.g. "redis.md". */
  file: string;
  /** 1-based, inclusive line range of the whole matched chunk. */
  start_line: number;
  /** 1-based, inclusive line range of the whole matched chunk. */
  end_line: number;
  /** Exact original substring from the chunk (no whitespace folding/ellipsis). */
  quote: string;
  /** 1-based line range actually covered by `quote` (subset of chunk range). */
  quote_start_line?: number;
  quote_end_line?: number;
  /** Zero-based chunk index within the source file (diagnostic). */
  chunk_index?: number;
}

export interface SearchResult {
  path: string;
  title: string;
  /** Query-centred snippet from the best-matching source chunk; falls back to page summary. */
  snippet: string;
  score: number;
  type: string;
  /** Min hop distance from a BM25/vector seed. 0 = direct text hit, >0 = graph-expanded. */
  hop?: number;
  /** Title of the previous-hop page on the shortest path (only when hop > 0). */
  via?: string;
  /** Wikilink neighbours (out + in), de-duplicated and capped. */
  related?: RelatedPage[];
  /** Original-source snippets backing this hit (phase 1). Absent when no chunk is indexed. */
  evidence?: SearchEvidence[];
}

export interface SearchTimings {
  /** Query embedding HTTP call. */
  embeddingMs: number;
  /** Vector cosine/top-k + chunk→page mapping. */
  vectorMs: number;
  /** Read model/graph load (cached after first query). */
  graphMs: number;
  /** Evidence chunk read + snippet selection. */
  evidenceMs: number;
  /** Whole search handler (excluding HTTP framing). */
  totalMs: number;
  /** Optional query rewrite HTTP call. */
  rewriteMs?: number;
  /** Optional cross-encoder rerank HTTP call. */
  rerankMs?: number;
}

export interface SearchResponse {
  results: SearchResult[];
  /** Wikilink edges where both endpoints are in `results`. */
  links: ResultLink[];
  count: number;
  /** Present only when `SearchOptions.debugTimings` is true. */
  timings?: SearchTimings;
}

export interface WikiSourceConfig {
  /** 名称（唯一标识） */
  name: string;
  /** wiki 目录的绝对路径（里面应该有 wiki/ 子目录） */
  path: string;
}

export interface WikiSourceState {
  name: string;
  path: string;
  status: "scanning" | "ready" | "error";
  error?: string;
  pageCount?: number;
  lastSyncAt?: string;
  /** 最近一次索引重建得到的图质量统计。 */
  graphStats?: WikiGraphStats;
}

export const GENERATION_WIKI_TYPES = [
  "source", "entity", "concept", "comparison",
  "query", "synthesis", "thesis", "methodology", "finding",
] as const;
