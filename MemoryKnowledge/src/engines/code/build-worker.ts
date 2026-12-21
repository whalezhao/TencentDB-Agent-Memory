/**
 * CodeGraph 建图 worker 入口（独立 tsdown entry，跑在 worker_threads 里）。
 *
 * 索引解析 / 编排 / SQLite 存储都是同步烧 CPU 的活，以前直接跑在 KS
 * 主线程上，会把 HTTP 事件循环饿死（wiki / code-graph 页面超时）。挪到这里后
 * 主线程只做建完后的 openIndex（廉价）与查询。每个建图任务起一个一次性
 * worker，结束即退出，天然回收 WASM 堆；并发数由 bridge 的信号量控制
 * （KNOWLEDGE_CODEGRAPH_BUILD_WORKERS，默认 2）。
 *
 * 增量优先：已有有效索引（schema 版本匹配）时走 open + cg.sync()；
 * 仅首次初始化、显式 forceFull、索引缺失/损坏/schema 版本不符时回退全量。
 */
import { parentPort, workerData } from "node:worker_threads";
import { createLogger } from "../../logger.js";
import { buildOrSyncIndex } from "./index-builder.js";

const log = createLogger("build-worker");

if (!parentPort) {
  throw new Error("codegraph build-worker entry must run inside a worker thread");
}

function unwrapCjs<T>(mod: T): T {
  const m = mod as unknown as { default?: unknown };
  return m && typeof m === "object" && m.default && typeof m.default === "object"
    ? (m.default as T)
    : mod;
}

async function build(): Promise<void> {
  const data = workerData as { projectPath: string; forceFull?: boolean };
  const projectPath = data.projectPath;
  const { CodeGraph, isInitialized, getCodeGraphDir } = unwrapCjs(await import("@colbymchenry/codegraph"));
  log.info("build start", { projectPath, forceFull: data.forceFull === true });
  const result = await buildOrSyncIndex(projectPath, {
    CodeGraph,
    isInitialized,
    getCodeGraphDir,
    forceFull: data.forceFull === true,
  });
  log.info("build complete", { projectPath, mode: result.mode, stats: result.stats });
  parentPort!.postMessage({ ok: true, stats: result.stats, mode: result.mode });
}

build().catch((err: any) => {
  log.error("build failed", {
    projectPath: (workerData as any)?.projectPath,
    error: String(err?.stack || err),
  });
  parentPort!.postMessage({ ok: false, error: String(err?.message || err) });
  process.exitCode = 1;
});