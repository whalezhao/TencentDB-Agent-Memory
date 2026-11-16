/**
 * CodeGraph 建图 worker 入口（独立 tsdown entry，跑在 worker_threads 里）。
 *
 * 全量索引的解析 / 编排 / SQLite 存储都是同步烧 CPU 的活，以前直接跑在 KS
 * 主线程上，会把 HTTP 事件循环饿死（wiki / code-graph 页面超时）。挪到这里后
 * 主线程只做建完后的 openIndex（廉价）与查询。每个建图任务起一个一次性
 * worker，结束即退出，天然回收 WASM 堆；并发数由 bridge 的信号量控制
 * （KNOWLEDGE_CODEGRAPH_BUILD_WORKERS，默认 2）。
 */
import { parentPort, workerData } from "node:worker_threads";
import { createLogger } from "../../logger.js";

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
  const projectPath = (workerData as { projectPath: string }).projectPath;
  const { CodeGraph, isInitialized } = unwrapCjs(await import("@colbymchenry/codegraph"));
  const initialized = isInitialized(projectPath);
  log.info("build start", { projectPath, initialized });
  let cg: any;
  if (initialized) {
    // 已有索引，打开并重新全量索引
    log.info("Re-indexing existing project");
    cg = await CodeGraph.open(projectPath);
    await cg.indexAll();
  } else {
    // 首次初始化：创建目录结构 + DB + 全量索引
    log.info("First-time init + index");
    cg = await CodeGraph.init(projectPath, { index: true });
  }
  const stats = cg.getStats();
  cg.close?.();
  log.info("build complete", { projectPath, stats });
  parentPort!.postMessage({ ok: true, stats });
}

build().catch((err: any) => {
  log.error("build failed", { projectPath: (workerData as any)?.projectPath, error: String(err?.stack || err) });
  parentPort!.postMessage({ ok: false, error: String(err?.message || err) });
  process.exitCode = 1;
});
