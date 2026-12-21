/**
 * CodeGraph 索引健康检查（增量 vs 全量构建判据）。
 *
 * 只有同时满足以下条件的索引才允许走 CodeGraph.open + cg.sync() 增量路径：
 *   1. `.codegraph/codegraph.db` 存在且带 codegraph schema（isInitialized）
 *   2. SQLite 可读、`schema_versions` 可查询
 *   3. 当前 schema 版本 == 当前 codegraph 版本期望的 CURRENT_SCHEMA_VERSION
 *
 * 其余情况（缺失 / 损坏 / 非 SQLite / schema 版本不符）一律回退全量 init+index。
 */

import { createRequire } from "node:module";
import { join } from "node:path";

export type IndexHealth =
  | { state: "ready" }
  | { state: "missing" }
  | { state: "corrupt"; reason: string }
  | {
      state: "schema_mismatch";
      reason: string;
      currentVersion: number | null;
      expectedVersion: number | null;
    };

export interface InspectIndexOptions {
  isInitialized: (projectPath: string) => boolean;
  getCodeGraphDir: (projectPath: string) => string;
  /** 不传则从已安装的 @colbymchenry/codegraph 平台包动态读取。 */
  expectedSchemaVersion?: number | null;
}

let cachedExpectedVersion: number | null | undefined;

/**
 * 读取当前安装的 codegraph 期望的 schema 版本（CURRENT_SCHEMA_VERSION）。
 *
 * codegraph 主包只导出 SDK API，不导出 migrations 常量；从平台包内部路径读取
 * （与 bridge.resolveToolsPath 相同的解析方式）。解析失败返回 null —— 调用方
 * 会跳过版本比对，而不是误判所有索引为损坏。
 */
export function expectedCodeGraphSchemaVersion(): number | null {
  if (cachedExpectedVersion !== undefined) return cachedExpectedVersion;
  try {
    const appRequire = createRequire(import.meta.url);
    const cgEntry = appRequire.resolve("@colbymchenry/codegraph");
    const cgRequire = createRequire(cgEntry);
    const platform = `${process.platform}-${process.arch}`;
    const migrationsPath = cgRequire.resolve(
      `@colbymchenry/codegraph-${platform}/lib/dist/db/migrations.js`,
    );
    const mod = cgRequire(migrationsPath) as { CURRENT_SCHEMA_VERSION?: unknown };
    cachedExpectedVersion =
      typeof mod.CURRENT_SCHEMA_VERSION === "number" ? mod.CURRENT_SCHEMA_VERSION : null;
  } catch {
    cachedExpectedVersion = null;
  }
  return cachedExpectedVersion;
}

/** 测试用：清空期望版本缓存。 */
export function resetExpectedSchemaVersionCache(): void {
  cachedExpectedVersion = undefined;
}

function readSchemaVersion(dbPath: string): number | null {
  // 延迟加载 node:sqlite，避免仅 import 本模块（服务启动装配阶段）就触发
  // ExperimentalWarning；真正做索引健康检查时才打开只读连接。
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT MAX(version) AS version FROM schema_versions")
      .get() as { version?: number | bigint | null } | undefined;
    if (row?.version === null || row?.version === undefined) return null;
    return Number(row.version);
  } finally {
    try {
      db.close();
    } catch {
      // best-effort
    }
  }
}

export function inspectIndexHealth(
  projectPath: string,
  opts: InspectIndexOptions,
): IndexHealth {
  let initialized = false;
  try {
    initialized = opts.isInitialized(projectPath);
  } catch (err) {
    return {
      state: "corrupt",
      reason: `isInitialized failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!initialized) {
    return { state: "missing" };
  }

  const dbPath = join(opts.getCodeGraphDir(projectPath), "codegraph.db");
  let currentVersion: number | null;
  try {
    currentVersion = readSchemaVersion(dbPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // 只读探针遇到 busy/locked 不代表索引损坏（例如另一进程正在写），
    // 保守视为可用，避免把健康索引误判为损坏后删除重建。
    if (/locked|busy/i.test(msg)) {
      return { state: "ready" };
    }
    return { state: "corrupt", reason: msg };
  }
  if (currentVersion === null) {
    return { state: "corrupt", reason: "schema_versions table is empty" };
  }

  const expectedVersion = opts.expectedSchemaVersion ?? expectedCodeGraphSchemaVersion();
  if (expectedVersion !== null && currentVersion !== expectedVersion) {
    return {
      state: "schema_mismatch",
      reason: `schema version ${currentVersion} != expected ${expectedVersion}`,
      currentVersion,
      expectedVersion,
    };
  }
  return { state: "ready" };
}