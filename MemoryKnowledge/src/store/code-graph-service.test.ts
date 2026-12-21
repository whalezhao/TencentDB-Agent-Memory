import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb } from "../db/client.js";
import { SqliteKnowledgeStore } from "./sqlite-store.js";
import { CodeGraphService, type CodeGraphWorker } from "./code-graph-service.js";

const tmpDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "cg-service-test-"));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function setup(workerImpl?: CodeGraphWorker) {
  const { db, raw } = createDb({ path: ":memory:" });
  const store = new SqliteKnowledgeStore(db);
  const dataRoot = tempDir();
  const contexts: Parameters<CodeGraphWorker>[0][] = [];
  const worker: CodeGraphWorker = async (ctx) => {
    contexts.push(ctx);
    if (workerImpl) return workerImpl(ctx);
    return {
      commitHash: "aaaaaaaaaaaa",
      stats: { files: 1, nodes: 2, edges: 3 },
    };
  };
  const service = new CodeGraphService({
    store,
    dataRoot,
    worker,
    localWorker: worker,
    logger: { warn: () => {}, info: () => {} },
  });
  return { db, raw, store, service, dataRoot, contexts };
}

describe("CodeGraphService sync semantics", () => {
  it("manual sync always forces rebuild even when commit_hash is unchanged; audit distinguishes auto/manual", async () => {
    const { store, service, contexts } = setup();
    const created = store.createCodeGraph({
      service_id: "svc",
      team_id: "team",
      repo_url: "https://example.com/repo.git",
      branch: "main",
    });
    const id = created.row.code_graph_id;
    store.updateCodeGraphStatus("svc", id, {
      status: "ready",
      commit_hash: "aaaaaaaaaaaa",
      version: 1,
    });

    const manual = service.sync("svc", "team", id, "u1");
    expect(manual.kind).toBe("ok");
    await service.onIdle(id);
    expect(contexts.length).toBe(1);

    let row = store.getCodeGraph("svc", "team", id)!;
    expect(row.commit_hash).toBe("aaaaaaaaaaaa");
    expect(row.status).toBe("ready");
    expect(row.version).toBe(2);
    expect(row.stats_json).toContain('"files":1');

    const audits = store.listCodeGraphAudit("svc", id);
    expect(audits.some((a) => a.action === "ingest" && a.detail === "manual sync")).toBe(true);

    const auto = service.sync("svc", "team", id, undefined, { trigger: "auto" });
    expect(auto.kind).toBe("ok");
    await service.onIdle(id);
    expect(contexts.length).toBe(2);
    row = store.getCodeGraph("svc", "team", id)!;
    expect(row.version).toBe(3);
    expect(
      store.listCodeGraphAudit("svc", id).some((a) => a.action === "ingest" && a.detail === "auto sync"),
    ).toBe(true);
  });

  it("keeps not_found and busy return semantics", async () => {
    const { store, service } = setup();
    expect(service.sync("svc", "team", "missing")).toEqual({ kind: "not_found" });

    const created = store.createCodeGraph({
      service_id: "svc",
      team_id: "team",
      repo_url: "https://example.com/repo2.git",
      branch: "main",
    });
    const id = created.row.code_graph_id;
    store.updateCodeGraphStatus("svc", id, { status: "processing", internal_status: "indexing" });
    const busy = service.sync("svc", "team", id);
    expect(busy).toEqual({ kind: "busy", status: "processing", step: "indexing" });
  });

  it("local build defaults to incremental and passes explicit forceFull", async () => {
    const { store, service, dataRoot, contexts } = setup();
    const created = store.createCodeGraph({
      service_id: "svc",
      team_id: "team",
      repo_url: "https://example.com/repo3.git",
      branch: "main",
    });
    const id = created.row.code_graph_id;
    const dir = join(dataRoot, "svc", "team", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.ts"), "export function a() { return 1; }\n");
    store.updateCodeGraphStatus("svc", id, { status: "ready", version: 1 });

    const incremental = service.build("svc", "team", id);
    expect(incremental.kind).toBe("ok");
    await service.onIdle(id);
    expect(contexts[0]?.forceFull).toBe(false);
    expect(
      store.listCodeGraphAudit("svc", id).some((a) => a.detail === "build from local dir"),
    ).toBe(true);

    const forced = service.build("svc", "team", id, "u1", { forceFull: true });
    expect(forced.kind).toBe("ok");
    await service.onIdle(id);
    expect(contexts[1]?.forceFull).toBe(true);
    expect(
      store.listCodeGraphAudit("svc", id).some((a) => a.detail === "full rebuild from local dir"),
    ).toBe(true);
  });

  it("records failed status and keeps delete-during-processing cancellation behavior", async () => {
    let rejectWorker: ((err: Error) => void) | null = null;
    let resolveWorker: (() => void) | null = null;
    const { store, service } = setup(async () => {
      await new Promise<void>((resolve, reject) => {
        resolveWorker = resolve;
        rejectWorker = reject;
      });
      return { commitHash: "bbbbbbbbbbbb", stats: { files: 1, nodes: 1, edges: 0 } };
    });

    const created = store.createCodeGraph({
      service_id: "svc",
      team_id: "team",
      repo_url: "https://example.com/repo4.git",
      branch: "main",
    });
    const id = created.row.code_graph_id;
    store.updateCodeGraphStatus("svc", id, { status: "ready", version: 1 });

    expect(service.sync("svc", "team", id).kind).toBe("ok");
    await vi.waitFor(() => expect(rejectWorker).not.toBeNull());
    rejectWorker!(new Error("boom"));
    await service.onIdle(id);
    const failed = store.getCodeGraph("svc", "team", id)!;
    expect(failed.status).toBe("failed");
    expect(failed.sync_error).toContain("boom");

    // delete while processing: worker finishes but must not be marked ready
    resolveWorker = null;
    rejectWorker = null;
    expect(service.sync("svc", "team", id).kind).toBe("ok");
    await vi.waitFor(() => expect(resolveWorker).not.toBeNull());
    expect(service.delete("svc", "team", id)).toBe(true);
    resolveWorker!();
    await service.onIdle(id);
    expect(store.getCodeGraphById("svc", id)).toBeNull();
  });
});