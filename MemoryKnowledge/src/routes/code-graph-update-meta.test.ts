import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb } from "../db/client.js";
import { SqliteKnowledgeStore } from "../store/sqlite-store.js";
import { CodeGraphService, type CodeGraphWorker } from "../store/code-graph-service.js";
import { createCodeGraphRoutes } from "./code-graph.js";

const tmpDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "cg-route-test-"));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function setup() {
  const { db } = createDb({ path: ":memory:" });
  const store = new SqliteKnowledgeStore(db);
  const unusedWorker: CodeGraphWorker = async () => ({
    commitHash: "aaaaaaaaaaaa",
    stats: { files: 0, nodes: 0, edges: 0 },
  });
  const cgService = new CodeGraphService({
    store,
    dataRoot: tempDir(),
    worker: unusedWorker,
    localWorker: unusedWorker,
  });
  const app = createCodeGraphRoutes({
    cgService,
    instancePool: {} as never,
    publicBaseUrl: "",
  });
  const created = store.createCodeGraph({
    service_id: "svc-1",
    team_id: "team-1",
    repo_url: "https://example.com/org/repo.git",
    branch: "main",
    repo_name: "https://example.com/org/repo.git",
  });
  return { app, store, id: created.row.code_graph_id };
}

async function postUpdate(
  app: ReturnType<typeof setup>["app"],
  body: Record<string, unknown>,
  serviceId = "svc-1",
) {
  return app.request("/update-meta", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-tdai-service-id": serviceId,
    },
    body: JSON.stringify(body),
  });
}

describe("POST /v3/code-graph/update-meta (display name)", () => {
  it("trims and persists repo_name without touching repository identity", async () => {
    const { app, store, id } = setup();

    const res = await postUpdate(app, {
      code_graph_id: id,
      repo_name: "  我的代码图谱  ",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      code: number;
      data: { repo_name: string; repo_url: string; branch: string; code_graph_id: string };
    };
    expect(body.code).toBe(0);
    expect(body.data.repo_name).toBe("我的代码图谱");
    expect(body.data.code_graph_id).toBe(id);
    expect(body.data.repo_url).toBe("https://example.com/org/repo.git");
    expect(body.data.branch).toBe("main");

    const row = store.getCodeGraphById("svc-1", id)!;
    expect(row.repo_name).toBe("我的代码图谱");
    expect(row.repo_url).toBe("https://example.com/org/repo.git");
    expect(row.branch).toBe("main");
  });

  it("rejects empty/whitespace-only names", async () => {
    const { app, store, id } = setup();
    for (const repo_name of ["", "   ", "\t\n", undefined]) {
      const res = await postUpdate(app, { code_graph_id: id, repo_name });
      expect(res.status).toBe(400);
    }
    const row = store.getCodeGraphById("svc-1", id)!;
    expect(row.repo_name).toBe("https://example.com/org/repo.git");
  });

  it("rejects over-long names and control characters", async () => {
    const { app, store, id } = setup();
    expect((await postUpdate(app, { code_graph_id: id, repo_name: "a".repeat(101) })).status).toBe(400);
    expect((await postUpdate(app, { code_graph_id: id, repo_name: "ok\nname" })).status).toBe(400);
    expect((await postUpdate(app, { code_graph_id: id, repo_name: "bad\u0000name" })).status).toBe(400);
    expect((await postUpdate(app, { code_graph_id: id, repo_name: ".." })).status).toBe(400);
    expect((await postUpdate(app, { code_graph_id: id, repo_name: "." })).status).toBe(400);
    expect(store.getCodeGraphById("svc-1", id)!.repo_name).toBe("https://example.com/org/repo.git");
  });

  it("allows exactly the max length and supports multi-byte names", async () => {
    const { app, store, id } = setup();
    const maxName = "图".repeat(100);
    expect((await postUpdate(app, { code_graph_id: id, repo_name: maxName })).status).toBe(200);
    expect(store.getCodeGraphById("svc-1", id)!.repo_name).toBe(maxName);
  });

  it("rejects attempts to mutate repo_url/branch and keeps summary compatibility", async () => {
    const { app, store, id } = setup();
    expect(
      (
        await postUpdate(app, {
          code_graph_id: id,
          repo_name: "new name",
          repo_url: "https://evil.example/other.git",
        })
      ).status,
    ).toBe(400);
    expect((await postUpdate(app, { code_graph_id: id, branch: "dev" })).status).toBe(400);

    const summaryRes = await postUpdate(app, { code_graph_id: id, summary: "自定义简介" });
    expect(summaryRes.status).toBe(200);
    const row = store.getCodeGraphById("svc-1", id)!;
    expect(row.repo_name).toBe("https://example.com/org/repo.git");
    expect(row.repo_url).toBe("https://example.com/org/repo.git");
    expect(row.branch).toBe("main");
    expect(row.summary).toBe("自定义简介");
  });

  it("requires at least one mutable field and enforces tenant isolation", async () => {
    const { app, store, id } = setup();
    expect((await postUpdate(app, { code_graph_id: id })).status).toBe(400);
    expect((await postUpdate(app, { code_graph_id: id, repo_name: "x" }, "svc-2")).status).toBe(404);
    expect(store.getCodeGraphById("svc-1", id)!.repo_name).toBe("https://example.com/org/repo.git");
  });
});