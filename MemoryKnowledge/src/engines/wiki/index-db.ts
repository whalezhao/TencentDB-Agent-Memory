/**
 * Per-wiki `index.db` connection management (设计 006).
 *
 * 每个 wiki 一个独立 SQLite 文件 `index.db`，放在该 wiki 的数据目录下（与正文 `.md`
 * 同目录同生命周期），承载本 wiki 的全部私有索引数据：
 *   - `wiki_fts`   FTS5 预分词倒排（BM25 全文检索）
 *   - `page_meta`  页元数据（title/type/rel_path/snippet；正文不入库，留磁盘）
 *   - `graph_edge` 知识图谱有向边（多跳 BFS/PPR 用；页面级 [[wikilink]]，保持兼容）
 *   - `source`     源文件一等实体（增量判断 + 生命周期；DDL 本轮建好，读写方法见 003 阶段）
 *   - `source_chunk`   源文件 chunk 唯一存储（source_file + chunk_index；含 1-based 行号/文本/sha）
 *   - `page_chunk_link` 页 → source chunk 的关联（多页可引用同一 chunk，不复制正文/向量）
 *   - `chunk_vec`     每个 source chunk 一条向量（float32 BLOB；无 embedding 时为空）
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
 * v3：chunk 去重——source_chunk（唯一 chunk）+ page_chunk_link（页关联）+ chunk_vec 按 chunk 唯一。
 */
export const INDEX_SCHEMA_VERSION = 3;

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

  // ⑤ 源文件 chunk 唯一存储（一个 source chunk 只存一份文本/行号/sha）。
  db.exec(
    `CREATE TABLE IF NOT EXISTS source_chunk (
       source_file  TEXT NOT NULL,
       chunk_index  INTEGER NOT NULL,
       start_line   INTEGER NOT NULL,
       end_line     INTEGER NOT NULL,
       text         TEXT NOT NULL,
       sha          TEXT NOT NULL,
       PRIMARY KEY (source_file, chunk_index)
     );`,
  );
  db.exec(`CREATE INDEX IF NOT EXISTS idx_source_chunk_sha ON source_chunk(sha);`);

  // ⑥ 页 → source chunk 关联（多页可引用同一 chunk；不复制 chunk 正文）。
  db.exec(
    `CREATE TABLE IF NOT EXISTS page_chunk_link (
       page_id      TEXT NOT NULL,
       source_file  TEXT NOT NULL,
       chunk_index  INTEGER NOT NULL,
       PRIMARY KEY (page_id, source_file, chunk_index)
     );`,
  );
  db.exec(`CREATE INDEX IF NOT EXISTS idx_page_chunk_link_page ON page_chunk_link(page_id);`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_page_chunk_link_source ON page_chunk_link(source_file);`);

  // ⑦ 向量召回：每个 source chunk 一条向量（float32 BLOB）。无 embedding 时为空。
  db.exec(
    `CREATE TABLE IF NOT EXISTS chunk_vec (
       source_file  TEXT NOT NULL,
       chunk_index  INTEGER NOT NULL,
       dim          INTEGER NOT NULL,
       vec          BLOB NOT NULL,
       PRIMARY KEY (source_file, chunk_index)
     );`,
  );
  db.exec(`CREATE INDEX IF NOT EXISTS idx_chunk_vec_source ON chunk_vec(source_file);`);

  // ⑧ 类型化实体-关系边（阶段2）。页面级 graph_edge 保持原样以兼容旧读路径。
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

  // ⑨ 构建指纹（启动时只校验、不重写）。
  db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(
    String(INDEX_SCHEMA_VERSION),
  );
}

function tableExists(db: Database.Database, table: string): boolean {
  return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(table);
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const cols = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

/**
 * v2 → v3 幂等迁移：旧 page_chunk 每个页面复制一份 chunk 正文、chunk_vec 每页一份向量。
 * 新结构把 chunk 正文/向量收敛为 source_chunk + chunk_vec（按 source_file+chunk_index 唯一），
 * 页面关系只保留 page_chunk_link。迁移后删除旧表，避免重复行继续占用空间/污染检索。
 */
function migrateLegacyChunkTables(db: Database.Database): void {
  const oldPageChunk = tableExists(db, "page_chunk") && hasColumn(db, "page_chunk", "page_id");
  const oldChunkVec = tableExists(db, "chunk_vec") && hasColumn(db, "chunk_vec", "page_id");
  if (!oldPageChunk && !oldChunkVec) return;

  db.transaction(() => {
    if (oldPageChunk) {
      db.exec(
        `CREATE TABLE IF NOT EXISTS source_chunk (
           source_file TEXT NOT NULL, chunk_index INTEGER NOT NULL,
           start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
           text TEXT NOT NULL, sha TEXT NOT NULL,
           PRIMARY KEY (source_file, chunk_index)
         );
         CREATE TABLE IF NOT EXISTS page_chunk_link (
           page_id TEXT NOT NULL, source_file TEXT NOT NULL, chunk_index INTEGER NOT NULL,
           PRIMARY KEY (page_id, source_file, chunk_index)
         );`,
      );
      // 同一 (source_file, chunk_index) 只保留第一份正文/行号（旧数据由同一 chunk 复制而来）。
      db.exec(
        `INSERT OR IGNORE INTO source_chunk(source_file, chunk_index, start_line, end_line, text, sha)
         SELECT source_file, chunk_index, start_line, end_line, text, sha
         FROM page_chunk ORDER BY page_id, source_file, chunk_index;`,
      );
      db.exec(
        `INSERT OR IGNORE INTO page_chunk_link(page_id, source_file, chunk_index)
         SELECT page_id, source_file, chunk_index FROM page_chunk;`,
      );
    }

    if (oldChunkVec) {
      db.exec(
        `CREATE TABLE IF NOT EXISTS chunk_vec_v3 (
           source_file TEXT NOT NULL, chunk_index INTEGER NOT NULL,
           dim INTEGER NOT NULL, vec BLOB NOT NULL,
           PRIMARY KEY (source_file, chunk_index)
         );`,
      );
      db.exec(
        `INSERT OR IGNORE INTO chunk_vec_v3(source_file, chunk_index, dim, vec)
         SELECT source_file, chunk_index, dim, vec FROM chunk_vec
         ORDER BY page_id, source_file, chunk_index;`,
      );
      db.exec(`DROP TABLE chunk_vec;`);
      db.exec(`ALTER TABLE chunk_vec_v3 RENAME TO chunk_vec;`);
    }

    if (oldPageChunk) db.exec(`DROP TABLE page_chunk;`);
  })();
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
    migrateLegacyChunkTables(db);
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

/** 源文件 chunk 唯一存储：一个 (source_file, chunk_index) 只有一份正文/行号/sha。 */
export interface SourceChunkRow {
  source_file: string;
  chunk_index: number;
  /** 1-based 闭区间。 */
  start_line: number;
  end_line: number;
  text: string;
  sha: string;
}

/** 页 → source chunk 的关联（多页可指向同一 chunk）。 */
export interface PageChunkLinkRow {
  page_id: string;
  source_file: string;
  chunk_index: number;
}

/** 读模型：页关联 + 唯一 chunk 内容（evidence 用）。 */
export interface PageChunkRow extends SourceChunkRow {
  page_id: string;
}

export interface ChunkVectorRow {
  source_file: string;
  chunk_index: number;
  dim: number;
  vec: Buffer;
  /** 引用该 chunk 的页面（检索时按 query 相关性选页）。 */
  page_ids?: string[];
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

/** 读证据 chunk（join 关联表，不复制正文）；传 pageIds 时只读这些页。 */
export function readPageChunks(db: Database.Database, pageIds?: string[]): PageChunkRow[] {
  if (pageIds && pageIds.length === 0) return [];
  const select = `SELECT l.page_id, c.source_file, c.chunk_index, c.start_line, c.end_line, c.text, c.sha
                  FROM page_chunk_link l
                  JOIN source_chunk c ON c.source_file = l.source_file AND c.chunk_index = l.chunk_index`;
  if (!pageIds) {
    return db
      .prepare(`${select} ORDER BY l.page_id, c.source_file, c.chunk_index`)
      .all() as PageChunkRow[];
  }
  const rows: PageChunkRow[] = [];
  for (let i = 0; i < pageIds.length; i += SQL_PARAM_BATCH) {
    const batch = pageIds.slice(i, i + SQL_PARAM_BATCH);
    rows.push(
      ...(db
        .prepare(
          `${select} WHERE l.page_id IN (${placeholders(batch.length)})
           ORDER BY l.page_id, c.source_file, c.chunk_index`,
        )
        .all(...batch) as PageChunkRow[]),
    );
  }
  return rows;
}

/**
 * 读全部唯一 chunk 向量（wiki 规模小；检索时一次载入做 JS 余弦 top-k）。
 * `page_ids` 来自关联表，用于把 chunk 命中映射到页面；chunk 本身不按页复制。
 */
export function readAllChunkVectors(db: Database.Database): ChunkVectorRow[] {
  const rows = db
    .prepare(
      `SELECT v.source_file, v.chunk_index, v.dim, v.vec,
              GROUP_CONCAT(l.page_id, char(31)) AS page_ids
       FROM chunk_vec v
       LEFT JOIN page_chunk_link l
         ON l.source_file = v.source_file AND l.chunk_index = v.chunk_index
       GROUP BY v.source_file, v.chunk_index
       ORDER BY v.source_file, v.chunk_index`,
    )
    .all() as Array<{ source_file: string; chunk_index: number; dim: number; vec: Buffer; page_ids: string | null }>;
  return rows.map((r) => ({
    source_file: r.source_file,
    chunk_index: r.chunk_index,
    dim: r.dim,
    vec: r.vec,
    page_ids: r.page_ids ? r.page_ids.split(String.fromCharCode(31)).filter(Boolean) : [],
  }));
}

/** Delete entity_edge rows whose source is stale/invalidated or endpoint page is gone. */
export function pruneEntityEdges(
  db: Database.Database,
  opts: {
    pageIds: Set<string>;
    sourceFiles: Set<string>;
    invalidateSources: Set<string>;
    /** Only touch rows touching synthetic `entity:` nodes (entity backfill). */
    syntheticOnly?: boolean;
  },
): void {
  const syntheticFilter = opts.syntheticOnly
    ? " AND (source_id LIKE 'entity:%' OR target_id LIKE 'entity:%')"
    : "";
  const delEdgeSource = db.prepare(`DELETE FROM entity_edge WHERE source_file = ?${syntheticFilter}`);
  const edgeSources = db
    .prepare(`SELECT DISTINCT source_file FROM entity_edge WHERE 1=1${syntheticFilter}`)
    .all() as Array<{ source_file: string }>;
  for (const { source_file } of edgeSources) {
    if (source_file && (!opts.sourceFiles.has(source_file) || opts.invalidateSources.has(source_file))) {
      delEdgeSource.run(source_file);
    }
  }

  const edgeEndpoints = db
    .prepare(`SELECT DISTINCT source_id, target_id FROM entity_edge WHERE 1=1${syntheticFilter}`)
    .all() as Array<{ source_id: string; target_id: string }>;
  const delEdge = db.prepare("DELETE FROM entity_edge WHERE source_id = ? AND target_id = ?");
  for (const e of edgeEndpoints) {
    const sourceOk = opts.pageIds.has(e.source_id) || e.source_id.startsWith("entity:");
    const targetOk = opts.pageIds.has(e.target_id) || e.target_id.startsWith("entity:");
    if (!sourceOk || !targetOk) {
      delEdge.run(e.source_id, e.target_id);
    }
  }
}

/**
 * 增量清理索引衍生数据（在写事务内调用）：
 * - 页已不存在 → 删除该页关联；
 * - 源已从磁盘消失/本次重抽取 → 删除该源关联、唯一 chunk、向量、entity_edge；
 * - entity_edge 端点页已不存在 → 删除。
 */
export function pruneIndexArtifacts(
  db: Database.Database,
  opts: { pageIds: Set<string>; sourceFiles: Set<string>; invalidateSources: Set<string> },
): void {
  const linkPages = db.prepare("SELECT DISTINCT page_id FROM page_chunk_link").all() as Array<{ page_id: string }>;
  const delLinkPage = db.prepare("DELETE FROM page_chunk_link WHERE page_id = ?");
  for (const { page_id } of linkPages) {
    if (!opts.pageIds.has(page_id)) delLinkPage.run(page_id);
  }

  const sourceRows = db.prepare("SELECT DISTINCT source_file FROM source_chunk").all() as Array<{
    source_file: string;
  }>;
  const staleSources = new Set(
    sourceRows
      .map((r) => r.source_file)
      .filter((sf) => !opts.sourceFiles.has(sf) || opts.invalidateSources.has(sf)),
  );
  const delLinkSource = db.prepare("DELETE FROM page_chunk_link WHERE source_file = ?");
  const delChunkSource = db.prepare("DELETE FROM source_chunk WHERE source_file = ?");
  const delVecSource = db.prepare("DELETE FROM chunk_vec WHERE source_file = ?");
  for (const sf of staleSources) {
    delLinkSource.run(sf);
    delChunkSource.run(sf);
    delVecSource.run(sf);
  }
  pruneEntityEdges(db, opts);
}

/** 覆盖写本次重抽取源产生的唯一 source chunk（调用前 prune 已清旧行）。 */
export function writeSourceChunks(db: Database.Database, rows: SourceChunkRow[]): void {
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO source_chunk(source_file, chunk_index, start_line, end_line, text, sha)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    stmt.run(r.source_file, r.chunk_index, r.start_line, r.end_line, r.text, r.sha);
  }
}

/**
 * 兼容入口：接受“页 + chunk 内容”的行，拆分写入唯一 source_chunk 与 page_chunk_link。
 * 新代码应分别调用 writeSourceChunks / writePageChunkLinks；此函数避免重复正文。
 */
export function writePageChunks(db: Database.Database, rows: PageChunkRow[]): void {
  const chunkByKey = new Map<string, SourceChunkRow>();
  const links: PageChunkLinkRow[] = [];
  for (const r of rows) {
    const key = `${r.source_file}\u0000${r.chunk_index}`;
    if (!chunkByKey.has(key)) {
      chunkByKey.set(key, {
        source_file: r.source_file,
        chunk_index: r.chunk_index,
        start_line: r.start_line,
        end_line: r.end_line,
        text: r.text,
        sha: r.sha,
      });
    }
    links.push({ page_id: r.page_id, source_file: r.source_file, chunk_index: r.chunk_index });
  }
  writeSourceChunks(db, [...chunkByKey.values()]);
  writePageChunkLinks(db, links);
}

/** 覆盖写页 → chunk 关联（不复制 chunk 正文）。 */
export function writePageChunkLinks(db: Database.Database, rows: PageChunkLinkRow[]): void {
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO page_chunk_link(page_id, source_file, chunk_index) VALUES (?, ?, ?)`,
  );
  for (const r of rows) stmt.run(r.page_id, r.source_file, r.chunk_index);
}

/** 写 chunk 向量（每个 source chunk 一条）。 */
export function writeChunkVectors(db: Database.Database, rows: ChunkVectorRow[]): void {
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO chunk_vec(source_file, chunk_index, dim, vec) VALUES (?, ?, ?, ?)`,
  );
  for (const r of rows) stmt.run(r.source_file, r.chunk_index, r.dim, r.vec);
}

/** 写类型化实体边（调用前 prune 已清旧源）。 */
export function writeEntityEdges(db: Database.Database, rows: EntityEdgeRow[]): void {
  // Mention edges are keyed by (page_id, entity_id) semantically; the table PK
  // also includes source_chunk, so a re-attributed mention from another chunk
  // would otherwise accumulate duplicate weighted edges.
  const delMention = db.prepare(
    `DELETE FROM entity_edge WHERE kind = 'mention' AND source_id = ? AND target_id = ?`,
  );
  const mentionPairs = new Set<string>();
  for (const r of rows) {
    if (r.kind !== "mention") continue;
    const key = `${r.source_id}\u0000${r.target_id}`;
    if (mentionPairs.has(key)) continue;
    mentionPairs.add(key);
    delMention.run(r.source_id, r.target_id);
  }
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
