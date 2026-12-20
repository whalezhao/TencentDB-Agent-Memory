/**
 * Per-wiki `index.db` connection management (设计 006).
 *
 * 每个 wiki 一个独立 SQLite 文件 `index.db`，放在该 wiki 的数据目录下（与正文 `.md`
 * 同目录同生命周期），承载本 wiki 的全部私有索引数据：
 *   - `wiki_fts`   FTS5 预分词倒排（BM25 全文检索）
 *   - `page_meta`  页元数据（title/type/rel_path/snippet；正文不入库，留磁盘）
 *   - `graph_edge` 知识图谱有向边（多跳 BFS/PPR 用；页面级 [[wikilink]]，保持兼容）
 *   - `source`     源文件一等实体（增量判断 + 生命周期；DDL 本轮建好，读写方法见 003 阶段）
 *   - `page_chunk` 页 ← 源文件 chunk 的证据映射（源文件 + 1-based 行号区间）
 *   - `chunk_vec`  chunk 向量（float32 BLOB；无 embedding 时为空，检索降级纯 BM25）
 *   - `entity_edge` 阶段1 LLM 抽取的**类型化**实体关系边（与 graph_edge 并存）
 *   - `meta`       索引构建指纹 / schema 版本（启动时只校验、不重写）
 *
 * 连接策略（设计 §4）：
 *   - 写（ingest/sync：重建 FTS5 + graph_edge + 更新 source）：**独立连接**，事务内完成
 *     → `wal_checkpoint(TRUNCATE)` → `close()`，不进池，避免被读池 LRU 驱逐的竞态。
 *   - 读（search/graph）：走 **LRU 连接池**，热 wiki 常驻、冷 wiki 驱逐。
 *
 * 内存上限 = POOL_MAX × cache_size（约 600MB），与 wiki 总数解耦；SQLite 打开连接
 * 亚毫秒、数据按 page 懒加载，不是"打开即全量入内存"，正是它根治 MiniSearch 20GB OOM 的原因。
 *
 * fd 约束（设计 §4.3）：WAL 每连接占 3 fd（db+wal+shm），`POOL_MAX × 3 + 富余` 需 ≤ ulimit -n。
 * POOL_MAX 与部署 ulimit 联动，默认 300（约 900 fd，建议 ulimit -n ≥ 2048）。
 */

import Database from "better-sqlite3";
import { LRUCache } from "lru-cache";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { existsSync } from "node:fs";

/**
 * 读连接池上限。与部署 ulimit 联动（WAL 每连接 3 fd，需 ulimit -n ≥ POOL_MAX*3 + 富余）。
 * 可用环境变量覆盖（仅用于测试或特殊部署环境），默认 300。
 */
const POOL_MAX = (() => {
  const raw = process.env.KNOWLEDGE_WIKI_POOL_MAX;
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isInteger(n) && n > 0 ? n : 300;
})();

/** 每连接 page cache 上限（KB）；cache_size 用负数表示 KB。 */
const CACHE_KB = 2000;

/** 驱逐/关闭一个读连接：先 checkpoint 合并 WAL，再关闭。失败静默（连接可能已损坏）。 */
function disposeDb(db: Database.Database): void {
  try {
    if (db.open) {
      db.pragma("wal_checkpoint(TRUNCATE)");
      db.close();
    }
  } catch {
    /* best-effort：连接可能已被关闭或文件已删 */
  }
}

/**
 * 读连接 LRU 池（lru-cache，MIT）：热 wiki 连接常驻、冷 wiki 被驱逐。
 * 驱逐（超出 max）与显式 `delete`（wiki 删除）都会触发 `dispose` → checkpoint + close。
 */
const readPool = new LRUCache<string, Database.Database>({
  max: POOL_MAX,
  dispose: (db) => disposeDb(db),
});

/** 每个连接打开时统一设置的 pragma（设计 §4.2）。 */
function applyPragmas(db: Database.Database): void {
  db.pragma("journal_mode = WAL"); // 多读单写；search 期间 ingest 不阻塞读
  db.pragma("synchronous = NORMAL"); // WAL 下安全且快
  db.pragma(`cache_size = -${CACHE_KB}`); // 每连接 page cache 上限（负数=KB）
  db.pragma("busy_timeout = 5000"); // 写锁最多等 5s，避免偶发 SQLITE_BUSY
}

/**
 * index.db schema 版本。结构变更时 +1；master 启动/register 时若版本不符会重建一次。
 * v2：新增 page_chunk / chunk_vec / entity_edge / meta。
 */
export const INDEX_SCHEMA_VERSION = 2;

/** 建表（幂等）。仅在 initIndexDb（wiki 显式创建/启动校验）时调用。 */
function initSchema(db: Database.Database): void {
  // ① BM25：FTS5 虚拟表。存预分词后的空格 token 串，中文分词（jieba，降级 bigram）留在 JS tokenize()，
  //    FTS5 用 unicode61 仅按空格/标点切（与 __tests__/bm25-comparison 验证过的配置一致）。
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS wiki_fts USING fts5(
       page_id UNINDEXED,
       title_tok,
       content_tok,
       tokenize = 'unicode61 remove_diacritics 0'
     );`,
  );

  // ② 页元数据（搜索结果返回用，不含正文；正文在磁盘 .md）。
  db.exec(
    `CREATE TABLE IF NOT EXISTS page_meta (
       page_id   TEXT PRIMARY KEY,
       title     TEXT,
       type      TEXT,
       rel_path  TEXT,
       snippet   TEXT
     );`,
  );

  // ③ 图谱有向边（多跳 BFS 用；查询时读进内存构建小图，图谱数据小）。
  db.exec(
    `CREATE TABLE IF NOT EXISTS graph_edge (
       source_id TEXT NOT NULL,
       target_id TEXT NOT NULL,
       PRIMARY KEY (source_id, target_id)
     );`,
  );

  // ④ Source 管理表（003：源文件一等实体）。DDL 本轮建好保持 schema 稳定，
  //    读写方法（readSources/writeSource/markIngested/deleteSource）在 003 阶段补齐。
  db.exec(
    `CREATE TABLE IF NOT EXISTS source (
       filename          TEXT PRIMARY KEY,
       sha256            TEXT NOT NULL,
       size              INTEGER NOT NULL,
       status            TEXT NOT NULL,
       created_at        TEXT NOT NULL,
       updated_at        TEXT NOT NULL,
       last_modified_by  TEXT,
       ingested_at       TEXT,
       ingest_error      TEXT
     );`,
  );

  // ⑤ 证据定位：源文件 chunk ↔ 页。（同一页可由多个源/多个 chunk 支撑）
  db.exec(
    `CREATE TABLE IF NOT EXISTS page_chunk (
       page_id      TEXT NOT NULL,
       source_file  TEXT NOT NULL,
       chunk_index  INTEGER NOT NULL,
       start_line   INTEGER NOT NULL,
       end_line     INTEGER NOT NULL,
       text         TEXT NOT NULL,
       sha          TEXT NOT NULL,
       PRIMARY KEY (page_id, source_file, chunk_index)
     );`,
  );
  db.exec(`CREATE INDEX IF NOT EXISTS idx_page_chunk_source ON page_chunk(source_file);`);

  // ⑥ 向量召回：chunk 向量（float32 BLOB）。无 embedding 时该表为空。
  db.exec(
    `CREATE TABLE IF NOT EXISTS chunk_vec (
       page_id      TEXT NOT NULL,
       source_file  TEXT NOT NULL,
       chunk_index  INTEGER NOT NULL,
       dim          INTEGER NOT NULL,
       vec          BLOB NOT NULL,
       PRIMARY KEY (page_id, source_file, chunk_index)
     );`,
  );
  db.exec(`CREATE INDEX IF NOT EXISTS idx_chunk_vec_source ON chunk_vec(source_file);`);

  // ⑦ 类型化实体-关系边（阶段2）。页面级 graph_edge 保持原样以兼容旧读路径。
  db.exec(
    `CREATE TABLE IF NOT EXISTS entity_edge (
       source_id    TEXT NOT NULL,
       target_id    TEXT NOT NULL,
       label        TEXT NOT NULL DEFAULT '',
       kind         TEXT NOT NULL DEFAULT 'related',
       source_file  TEXT NOT NULL DEFAULT '',
       source_chunk TEXT NOT NULL DEFAULT '',
       weight       REAL NOT NULL DEFAULT 1,
       PRIMARY KEY (source_id, target_id, label, source_chunk)
     );`,
  );
  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_edge_source_file ON entity_edge(source_file);`);

  // ⑧ 构建指纹（启动时只校验、不重写）。
  db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(
    String(INDEX_SCHEMA_VERSION),
  );
}

function dbPath(wikiDir: string): string {
  return join(wikiDir, "index.db");
}

/**
 * ★ 显式建库：在 wiki 创建接口里调一次，建好 4 张表。幂等（IF NOT EXISTS）。
 * 此后 getReadDb / withWriteDb 只打开已存在的库、不建表。
 */
export function initIndexDb(wikiDir: string): void {
  const db = new Database(dbPath(wikiDir));
  applyPragmas(db);
  try {
    initSchema(db);
    db.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}

/**
 * 读连接（search/graph）：走池、复用。库必须已由 initIndexDb 建好。
 * 库不存在 → 抛错（视为"wiki 未正确创建/数据损坏"，不静默 lazy 建）。
 */
export function getReadDb(wikiId: string, wikiDir: string): Database.Database {
  let db = readPool.get(wikiId);
  if (!db || !db.open) {
    const path = dbPath(wikiDir);
    if (!existsSync(path)) {
      throw new Error(`index.db missing (wiki not created?): ${wikiId}`);
    }
    db = new Database(path, { readonly: false });
    applyPragmas(db);
    readPool.set(wikiId, db);
  }
  return db;
}

/**
 * 写连接（ingest/sync/rawWrite）：独立创建，事务内完成后 checkpoint + close，不进池。
 * `fn` 内的重建（FTS5 + graph_edge + page_meta + source）在同一事务里原子完成。
 */
export function withWriteDb<T>(wikiDir: string, fn: (db: Database.Database) => T): T {
  const path = dbPath(wikiDir);
  if (!existsSync(path)) {
    throw new Error(`index.db missing (wiki not created?): ${wikiDir}`);
  }
  const db = new Database(path);
  applyPragmas(db);
  try {
    const out = db.transaction(fn)(db);
    db.pragma("wal_checkpoint(TRUNCATE)");
    return out;
  } finally {
    db.close();
  }
}

/** wiki 删除：先关读连接（dispose 内部 checkpoint+close），调用方再 rmSync 目录。 */
export function evictWikiDb(wikiId: string): void {
  readPool.delete(wikiId);
}

/** 当前读池中的连接数（测试/可观测用）。 */
export function readPoolSize(): number {
  return readPool.size;
}

// ═══════════════════════════════════════════════════════════════════
// source 表读写（设计 003：源文件一等实体 + 增量抽取）
// ═══════════════════════════════════════════════════════════════════

/** 单个源文件的生命周期状态（文件粒度，与 wiki 粒度的 status 无关）。 */
export type SourceStatus = "uploaded" | "ingested" | "failed";

/** source 表一行（rawLs 返回、增量判断用）。 */
export interface SourceRow {
  filename: string;
  sha256: string;
  size: number;
  status: SourceStatus;
  created_at: string;
  updated_at: string;
  last_modified_by: string | null;
  ingested_at: string | null;
  ingest_error: string | null;
}

/** 计算内容 SHA-256（增量判断与 source 登记共用同一份 sha）。 */
export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * 按**原始字节**计算 SHA-256，用于二进制源文件（docx/pdf/...）的登记与增量判断。
 *
 * 与 `sha256()` 的关系：对纯文本 `sha256Bytes(Buffer.from(s,'utf-8')) === sha256(s)`，
 * 两者等价，故存量 md/txt 的 sha 不变、不会触发全量重跑。
 * 分开两个函数是为了让「按字节」与「按 utf-8 字符串」的语义显式化，避免改错存量行为。
 */
export function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * rawWrite 登记 source（设计 §3.4，先查再更新，非盲 UPSERT）。必须在 withWriteDb 事务内调用。
 * - 新文件 → INSERT，status=uploaded，last_modified_by=创建人；
 * - sha 变化 → UPDATE，**保留 created_at**，重置 uploaded、记最后变更人、清 ingest_error；
 * - sha 未变 → 幂等，什么都不动（相同内容重复上传，方案 a）。
 */
export function upsertSource(
  db: Database.Database,
  entry: { filename: string; sha256: string; size: number; userId?: string | null },
): "created" | "updated" | "unchanged" {
  const now = new Date().toISOString();
  const old = db.prepare("SELECT sha256 FROM source WHERE filename = ?").get(entry.filename) as
    | { sha256: string }
    | undefined;
  if (!old) {
    db.prepare(
      `INSERT INTO source(filename, sha256, size, status, created_at, updated_at, last_modified_by, ingested_at, ingest_error)
       VALUES (?, ?, ?, 'uploaded', ?, ?, ?, NULL, NULL)`,
    ).run(entry.filename, entry.sha256, entry.size, now, now, entry.userId ?? null);
    return "created";
  }
  if (old.sha256 !== entry.sha256) {
    db.prepare(
      `UPDATE source SET sha256 = ?, size = ?, status = 'uploaded', updated_at = ?, last_modified_by = ?, ingest_error = NULL
       WHERE filename = ?`,
    ).run(entry.sha256, entry.size, now, entry.userId ?? null, entry.filename);
    return "updated";
  }
  return "unchanged";
}

/** 读全部 source 行（rawLs），按 filename 排序。 */
export function listSources(db: Database.Database): SourceRow[] {
  return db
    .prepare(
      `SELECT filename, sha256, size, status, created_at, updated_at, last_modified_by, ingested_at, ingest_error
       FROM source ORDER BY filename`,
    )
    .all() as SourceRow[];
}

/** 读 filename → {sha256, status} 映射（增量判断用）。 */
export function readSourceStates(
  db: Database.Database,
): Map<string, { sha256: string; status: SourceStatus }> {
  const rows = db.prepare("SELECT filename, sha256, status FROM source").all() as Array<{
    filename: string;
    sha256: string;
    status: SourceStatus;
  }>;
  const m = new Map<string, { sha256: string; status: SourceStatus }>();
  for (const r of rows) m.set(r.filename, { sha256: r.sha256, status: r.status });
  return m;
}

/** 删除 source 行（rawRm / ingest 时文件已消失）。在事务内调用。 */
export function deleteSources(db: Database.Database, filenames: string[]): void {
  if (filenames.length === 0) return;
  const stmt = db.prepare("DELETE FROM source WHERE filename = ?");
  for (const fn of filenames) stmt.run(fn);
}

/**
 * ingest 后登记单个源的抽取结果（设计 §3.6 step 6，在索引重建同事务内调用）。
 * - 已有行：只更新 status/ingested_at/ingest_error，**不动** created_at/updated_at/sha256/size
 *   （sha 由 rawWrite 维护、内容未变；updated_at 表示"内容变更"，抽取不算内容变更）；
 * - 无行（源文件未经 rawWrite 直接落盘）：以磁盘现值 INSERT（created_at=updated_at=now）。
 * ok=true → ingested + ingested_at；ok=false → failed + ingest_error。
 */
export function recordSourceIngestResult(
  db: Database.Database,
  entry: { filename: string; sha256: string; size: number; ok: boolean; error?: string | null },
): void {
  const now = new Date().toISOString();
  const status: SourceStatus = entry.ok ? "ingested" : "failed";
  const ingestedAt = entry.ok ? now : null;
  const ingestError = entry.ok ? null : (entry.error ?? "unknown").slice(0, 500);
  const exists = db.prepare("SELECT 1 FROM source WHERE filename = ?").get(entry.filename);
  if (exists) {
    db.prepare(
      "UPDATE source SET status = ?, ingested_at = ?, ingest_error = ? WHERE filename = ?",
    ).run(status, ingestedAt, ingestError, entry.filename);
  } else {
    db.prepare(
      `INSERT INTO source(filename, sha256, size, status, created_at, updated_at, last_modified_by, ingested_at, ingest_error)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).run(entry.filename, entry.sha256, entry.size, status, now, now, ingestedAt, ingestError);
  }
}

/**
 * 增量分类（设计 §3.6 step 3，纯函数，便于单测）：
 * 对比"磁盘源文件"与"source 表上次状态"，判定各文件的去向。
 * - toIngest：新增 || 未成功抽取（status≠ingested，含 uploaded/failed）|| sha 变化 → 需抽取；
 * - skipped ：status=ingested 且 sha 未变 → 跳过 LLM（省 token）；
 * - deleted ：表中有但磁盘已无 → 待级联删除 + 删 source 行。
 */
export function classifySources(
  disk: Array<{ filename: string; sha256: string }>,
  oldStates: Map<string, { sha256: string; status: SourceStatus }>,
): { toIngest: string[]; skipped: string[]; deleted: string[] } {
  const diskNames = new Set(disk.map((d) => d.filename));
  const deleted = [...oldStates.keys()].filter((fn) => !diskNames.has(fn));
  const toIngest: string[] = [];
  const skipped: string[] = [];
  for (const d of disk) {
    const prev = oldStates.get(d.filename);
    if (!prev || prev.status !== "ingested" || prev.sha256 !== d.sha256) toIngest.push(d.filename);
    else skipped.push(d.filename);
  }
  return { toIngest, skipped, deleted };
}

// ═══════════════════════════════════════════════════════════════════
// page_chunk / chunk_vec / entity_edge / meta（阶段1-3）
// ═══════════════════════════════════════════════════════════════════

/** 一条证据 chunk：某页由某源文件的连续行区间支撑。 */
export interface PageChunkRow {
  page_id: string;
  source_file: string;
  chunk_index: number;
  /** 1-based 闭区间。 */
  start_line: number;
  end_line: number;
  text: string;
  sha: string;
}

export interface ChunkVectorRow {
  page_id: string;
  source_file: string;
  chunk_index: number;
  dim: number;
  vec: Buffer;
}

export interface EntityEdgeRow {
  source_id: string;
  target_id: string;
  label: string;
  kind: string;
  source_file: string;
  source_chunk: string;
  weight: number;
}

const SQL_PARAM_BATCH = 400;

function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(",");
}

/** 读证据 chunk；传 pageIds 时只读这些页（检索结果回填用）。 */
export function readPageChunks(db: Database.Database, pageIds?: string[]): PageChunkRow[] {
  if (pageIds && pageIds.length === 0) return [];
  if (!pageIds) {
    return db
      .prepare(
        `SELECT page_id, source_file, chunk_index, start_line, end_line, text, sha
         FROM page_chunk ORDER BY page_id, source_file, chunk_index`,
      )
      .all() as PageChunkRow[];
  }
  const rows: PageChunkRow[] = [];
  for (let i = 0; i < pageIds.length; i += SQL_PARAM_BATCH) {
    const batch = pageIds.slice(i, i + SQL_PARAM_BATCH);
    rows.push(
      ...(db
        .prepare(
          `SELECT page_id, source_file, chunk_index, start_line, end_line, text, sha
           FROM page_chunk WHERE page_id IN (${placeholders(batch.length)})
           ORDER BY page_id, source_file, chunk_index`,
        )
        .all(...batch) as PageChunkRow[]),
    );
  }
  return rows;
}

/** 读全部 chunk 向量（wiki 规模小；检索时一次载入做 JS 余弦 top-k）。 */
export function readAllChunkVectors(db: Database.Database): ChunkVectorRow[] {
  return db
    .prepare("SELECT page_id, source_file, chunk_index, dim, vec FROM chunk_vec")
    .all() as ChunkVectorRow[];
}

/**
 * 增量清理索引衍生数据（在写事务内调用）：
 * - 页已不存在 → 删除该页全部 chunk/vector；
 * - 源已从磁盘消失 → 删除该源全部 chunk/vector/entity_edge；
 * - 源本次被重抽取（sha 变化/首次）→ 删除旧 chunk/vector/entity_edge，稍后写新数据；
 * - entity_edge 端点页已不存在 → 删除。
 */
export function pruneIndexArtifacts(
  db: Database.Database,
  opts: { pageIds: Set<string>; sourceFiles: Set<string>; invalidateSources: Set<string> },
): void {
  const chunkPages = db.prepare("SELECT DISTINCT page_id FROM page_chunk").all() as Array<{ page_id: string }>;
  const delChunkPage = db.prepare("DELETE FROM page_chunk WHERE page_id = ?");
  const delVecPage = db.prepare("DELETE FROM chunk_vec WHERE page_id = ?");
  for (const { page_id } of chunkPages) {
    if (!opts.pageIds.has(page_id)) {
      delChunkPage.run(page_id);
      delVecPage.run(page_id);
    }
  }

  const sourceRows = db.prepare("SELECT DISTINCT source_file FROM page_chunk").all() as Array<{
    source_file: string;
  }>;
  const staleSources = new Set(
    sourceRows
      .map((r) => r.source_file)
      .filter((sf) => !opts.sourceFiles.has(sf) || opts.invalidateSources.has(sf)),
  );
  const delChunkSource = db.prepare("DELETE FROM page_chunk WHERE source_file = ?");
  const delVecSource = db.prepare("DELETE FROM chunk_vec WHERE source_file = ?");
  const delEdgeSource = db.prepare("DELETE FROM entity_edge WHERE source_file = ?");
  for (const sf of staleSources) {
    delChunkSource.run(sf);
    delVecSource.run(sf);
    delEdgeSource.run(sf);
  }

  const edgeSources = db.prepare("SELECT DISTINCT source_file FROM entity_edge").all() as Array<{
    source_file: string;
  }>;
  for (const { source_file } of edgeSources) {
    if (source_file && (!opts.sourceFiles.has(source_file) || opts.invalidateSources.has(source_file))) {
      delEdgeSource.run(source_file);
    }
  }

  const edgeEndpoints = db
    .prepare("SELECT DISTINCT source_id, target_id FROM entity_edge")
    .all() as Array<{ source_id: string; target_id: string }>;
  const delEdge = db.prepare("DELETE FROM entity_edge WHERE source_id = ? AND target_id = ?");
  for (const e of edgeEndpoints) {
    if (!opts.pageIds.has(e.source_id) || !opts.pageIds.has(e.target_id)) {
      delEdge.run(e.source_id, e.target_id);
    }
  }
}

/** 覆盖写本次重抽取源产生的证据 chunk（调用前 prune 已清旧行）。 */
export function writePageChunks(db: Database.Database, rows: PageChunkRow[]): void {
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO page_chunk(page_id, source_file, chunk_index, start_line, end_line, text, sha)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    stmt.run(r.page_id, r.source_file, r.chunk_index, r.start_line, r.end_line, r.text, r.sha);
  }
}

/** 写 chunk 向量（与 writePageChunks 同事务）。 */
export function writeChunkVectors(db: Database.Database, rows: ChunkVectorRow[]): void {
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO chunk_vec(page_id, source_file, chunk_index, dim, vec)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const r of rows) stmt.run(r.page_id, r.source_file, r.chunk_index, r.dim, r.vec);
}

/** 写类型化实体边（调用前 prune 已清旧源）。 */
export function writeEntityEdges(db: Database.Database, rows: EntityEdgeRow[]): void {
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO entity_edge(source_id, target_id, label, kind, source_file, source_chunk, weight)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    stmt.run(r.source_id, r.target_id, r.label, r.kind, r.source_file, r.source_chunk, r.weight);
  }
}

/** 读类型化实体边（阶段2 PPR 建图用）。 */
export function readEntityEdges(db: Database.Database): EntityEdgeRow[] {
  return db
    .prepare(
      `SELECT source_id, target_id, label, kind, source_file, source_chunk, weight
       FROM entity_edge ORDER BY source_id, target_id`,
    )
    .all() as EntityEdgeRow[];
}

/** 读 meta 值；不存在返回 undefined。 */
export function readMeta(db: Database.Database, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

/** 写 meta 值。 */
export function writeMeta(db: Database.Database, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(key, value);
}
