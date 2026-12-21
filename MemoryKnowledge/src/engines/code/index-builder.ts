/**
 * 索引构建统一入口：已有有效索引走增量 sync，否则/强制时全量 init+index。
 *
 * 被 bridge.indexProject（主线程兜底）与 build-worker.ts（worker 线程）共用，
 * 保证两条路径的增量/全量判据完全一致。
 */

import { existsSync, rmSync } from "node:fs";
import { createLogger } from "../../logger.js";
import { expectedCodeGraphSchemaVersion, inspectIndexHealth } from "./index-state.js";

const log = createLogger("codegraph-index");

export interface BuildOrSyncDeps {
  CodeGraph: {
    init(projectPath: string, options?: { index?: boolean }): Promise<any>;
    open(projectPath: string, options?: { sync?: boolean; readOnly?: boolean }): Promise<any>;
  };
  isInitialized: (projectPath: string) => boolean;
  getCodeGraphDir: (projectPath: string) => string;
  /** 显式强制全量重建（删除/丢弃既有索引后 init+index）。 */
  forceFull?: boolean;
}

export interface BuildOrSyncResult {
  mode: "incremental" | "full";
  reason: string;
  stats?: unknown;
}

export async function buildOrSyncIndex(
  projectPath: string,
  deps: BuildOrSyncDeps,
): Promise<BuildOrSyncResult> {
  const expectedSchemaVersion = expectedCodeGraphSchemaVersion();
  const health = inspectIndexHealth(projectPath, {
    isInitialized: deps.isInitialized,
    getCodeGraphDir: deps.getCodeGraphDir,
    expectedSchemaVersion,
  });

  if (!deps.forceFull && health.state === "ready") {
    let cg: any = null;
    try {
      log.info("incremental index sync start", { projectPath });
      cg = await deps.CodeGraph.open(projectPath);
      const result = await cg.sync();
      const stats = cg.getStats();
      log.info("incremental index sync complete", {
        projectPath,
        filesChanged: result?.filesChanged ?? undefined,
        stats,
      });
      return { mode: "incremental", reason: "existing valid index", stats };
    } catch (err) {
      log.warn("incremental index sync failed, falling back to full rebuild", {
        projectPath,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      try {
        cg?.close?.();
      } catch {
        // best-effort
      }
    }
  } else if (deps.forceFull) {
    log.info("force full index rebuild requested", { projectPath });
  } else {
    const reason =
      health.state === "ready" ? "ready" : `${health.state}:${"reason" in health ? health.reason : ""}`;
    log.info("full index required", { projectPath, health: reason });
  }

  // 全量：先清掉旧索引目录（可能损坏/版本不符/强制重建），再 init+index。
  // 只在确认要走全量路径时删除，避免增量失败前误删。
  const indexDir = deps.getCodeGraphDir(projectPath);
  if (existsSync(indexDir)) {
    rmSync(indexDir, { recursive: true, force: true });
  }
  let cg: any = null;
  try {
    log.info("full index start", { projectPath });
    cg = await deps.CodeGraph.init(projectPath, { index: true });
    const stats = cg.getStats();
    log.info("full index complete", { projectPath, stats });
    return { mode: "full", reason: "full rebuild", stats };
  } finally {
    try {
      cg?.close?.();
    } catch {
      // best-effort
    }
  }
}