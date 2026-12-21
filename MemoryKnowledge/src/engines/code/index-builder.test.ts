import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";

import { buildOrSyncIndex } from "./index-builder.js";
import { expectedCodeGraphSchemaVersion, inspectIndexHealth } from "./index-state.js";

const require = createRequire(import.meta.url);
const cgMod = require("@colbymchenry/codegraph") as {
  CodeGraph: any;
  isInitialized: (p: string) => boolean;
  getCodeGraphDir: (p: string) => string;
};

const tmpDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "cg-index-test-"));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function createSchemaDb(projectDir: string, version: number): void {
  const dir = join(projectDir, ".codegraph");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "codegraph.db"));
  try {
    db.exec("CREATE TABLE schema_versions (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, description TEXT)");
    db.prepare("INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)").run(
      version,
      Date.now(),
      "test",
    );
  } finally {
    db.close();
  }
}

function readDb(projectDir: string): {
  files: string[];
  nodes: string[];
  edges: Array<{ source: string; target: string; kind: string }>;
  stats: { files: number; nodes: number; edges: number };
} {
  const db = new DatabaseSync(join(projectDir, ".codegraph", "codegraph.db"), { readOnly: true });
  try {
    const files = (db.prepare("SELECT path FROM files ORDER BY path").all() as Array<{ path: string }>).map(
      (r) => r.path,
    );
    const nodes = (db.prepare("SELECT name FROM nodes ORDER BY name").all() as Array<{ name: string }>).map(
      (r) => r.name,
    );
    const edges = db
      .prepare(
        `SELECT sn.name AS source, tn.name AS target, e.kind AS kind
         FROM edges e
         JOIN nodes sn ON sn.id = e.source
         JOIN nodes tn ON tn.id = e.target
         ORDER BY source, target, kind`,
      )
      .all() as Array<{ source: string; target: string; kind: string }>;
    return {
      files,
      nodes,
      edges: edges.map((e) => ({ ...e })),
      stats: { files: files.length, nodes: nodes.length, edges: edges.length },
    };
  } finally {
    db.close();
  }
}

function writeSource(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

describe("index-state / buildOrSyncIndex", () => {
  it("uses open + cg.sync() for a ready index and init only for missing/mismatch/force", async () => {
    const project = tempDir();
    const expected = expectedCodeGraphSchemaVersion();
    expect(expected).not.toBeNull();
    createSchemaDb(project, expected as number);

    const sync = vi.fn().mockResolvedValue({ filesChanged: 1 });
    const indexAll = vi.fn();
    const close = vi.fn();
    const open = vi.fn().mockResolvedValue({
      sync,
      indexAll,
      getStats: () => ({ fileCount: 1, nodeCount: 2, edgeCount: 3 }),
      close,
    });
    const init = vi.fn().mockResolvedValue({
      getStats: () => ({ fileCount: 1, nodeCount: 2, edgeCount: 3 }),
      close: vi.fn(),
    });
    const deps = {
      CodeGraph: { open, init },
      isInitialized: () => true,
      getCodeGraphDir: (p: string) => join(p, ".codegraph"),
    };

    const incremental = await buildOrSyncIndex(project, deps);
    expect(incremental.mode).toBe("incremental");
    expect(open).toHaveBeenCalledWith(project);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(indexAll).not.toHaveBeenCalled();
    expect(init).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);

    // explicit forceFull bypasses incremental
    open.mockClear();
    const forced = await buildOrSyncIndex(project, { ...deps, forceFull: true });
    expect(forced.mode).toBe("full");
    expect(init).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();

    // sync failure falls back to full init
    createSchemaDb(project, expected as number);
    open.mockClear();
    init.mockClear();
    sync.mockRejectedValueOnce(new Error("corrupt index"));
    const fallback = await buildOrSyncIndex(project, deps);
    expect(fallback.mode).toBe("full");
    expect(open).toHaveBeenCalledTimes(1);
    expect(init).toHaveBeenCalledTimes(1);
  });

  it("falls back to full rebuild when index is missing or corrupt", async () => {
    const missing = tempDir();
    const open = vi.fn();
    const initMissing = vi.fn().mockResolvedValue({ getStats: () => ({}), close: vi.fn() });
    const missingRes = await buildOrSyncIndex(missing, {
      CodeGraph: { open, init: initMissing },
      isInitialized: () => false,
      getCodeGraphDir: (p) => join(p, ".codegraph"),
    });
    expect(missingRes.mode).toBe("full");
    expect(open).not.toHaveBeenCalled();
    expect(initMissing).toHaveBeenCalledTimes(1);

    const corrupt = tempDir();
    mkdirSync(join(corrupt, ".codegraph"), { recursive: true });
    writeFileSync(join(corrupt, ".codegraph", "codegraph.db"), "this is not a sqlite database");
    const health = inspectIndexHealth(corrupt, {
      isInitialized: () => true,
      getCodeGraphDir: (p) => join(p, ".codegraph"),
      expectedSchemaVersion: 11,
    });
    expect(health.state).toBe("corrupt");
    open.mockClear();
    const initCorrupt = vi.fn().mockResolvedValue({ getStats: () => ({}), close: vi.fn() });
    const corruptRes = await buildOrSyncIndex(corrupt, {
      CodeGraph: { open, init: initCorrupt },
      isInitialized: () => true,
      getCodeGraphDir: (p) => join(p, ".codegraph"),
    });
    expect(corruptRes.mode).toBe("full");
    expect(open).not.toHaveBeenCalled();
    expect(initCorrupt).toHaveBeenCalledTimes(1);
  });

  it("detects schema version mismatch and falls back to full rebuild", async () => {
    const project = tempDir();
    const expected = expectedCodeGraphSchemaVersion() as number;
    createSchemaDb(project, expected + 99);

    const health = inspectIndexHealth(project, {
      isInitialized: () => true,
      getCodeGraphDir: (p) => join(p, ".codegraph"),
      expectedSchemaVersion: expected,
    });
    expect(health.state).toBe("schema_mismatch");

    const open = vi.fn();
    const init = vi.fn().mockResolvedValue({
      getStats: () => ({}),
      close: vi.fn(),
    });
    const result = await buildOrSyncIndex(project, {
      CodeGraph: { open, init },
      isInitialized: () => true,
      getCodeGraphDir: (p) => join(p, ".codegraph"),
    });
    expect(result.mode).toBe("full");
    expect(open).not.toHaveBeenCalled();
    expect(init).toHaveBeenCalledTimes(1);
  });
});

describe("real codegraph incremental convergence", () => {
  it("incrementally syncs one-file edits and converges after delete/rename/branch switch", async () => {
    const project = tempDir();
    writeSource(project, {
      "b.ts": "export function beta() { return 1; }\n",
      "a.ts": "import { beta } from './b';\nexport function alpha() { return beta(); }\n",
      "c.ts": "export function gamma() { return 3; }\n",
    });
    const deps = {
      CodeGraph: cgMod.CodeGraph,
      isInitialized: cgMod.isInitialized,
      getCodeGraphDir: cgMod.getCodeGraphDir,
    };

    const first = await buildOrSyncIndex(project, deps);
    expect(first.mode).toBe("full");
    const initial = readDb(project);
    expect(initial.files).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(initial.nodes).toContain("alpha");
    expect(initial.nodes).toContain("beta");
    expect(initial.nodes).toContain("gamma");
    expect(initial.edges.length).toBeGreaterThan(0);

    // modify one file -> incremental path (not full)
    writeSource(project, {
      "a.ts": "import { beta } from './b';\nexport function alpha() { return beta() + beta(); }\n",
    });
    const second = await buildOrSyncIndex(project, deps);
    expect(second.mode).toBe("incremental");

    // delete c.ts, rename b.ts -> d.ts, change exports and call edges
    rmSync(join(project, "c.ts"));
    rmSync(join(project, "b.ts"));
    writeSource(project, {
      "d.ts": "export function delta() { return 2; }\n",
      "a.ts": "import { delta } from './d';\nexport function alpha() { return delta(); }\n",
    });
    const third = await buildOrSyncIndex(project, deps);
    expect(third.mode).toBe("incremental");
    const afterRename = readDb(project);
    expect(afterRename.files).toEqual(["a.ts", "d.ts"]);
    expect(afterRename.nodes).not.toContain("gamma");
    expect(afterRename.nodes).not.toContain("beta");
    expect(afterRename.nodes).toContain("delta");
    expect(afterRename.nodes).toContain("alpha");

    // compare against a fresh full index of the same tree (node/edge convergence)
    const fresh = tempDir();
    writeSource(fresh, {
      "d.ts": "export function delta() { return 2; }\n",
      "a.ts": "import { delta } from './d';\nexport function alpha() { return delta(); }\n",
    });
    await buildOrSyncIndex(fresh, { ...deps, forceFull: true });
    const freshState = readDb(fresh);
    expect(afterRename.files).toEqual(freshState.files);
    expect(afterRename.nodes).toEqual(freshState.nodes);
    expect(afterRename.edges).toEqual(freshState.edges);

    // simulate branch switch: replace whole tree, sync, compare with fresh full index
    rmSync(join(project, "a.ts"));
    rmSync(join(project, "d.ts"));
    writeSource(project, {
      "x.ts": "export function omega() { return 42; }\n",
      "y.ts": "import { omega } from './x';\nexport function psi() { return omega(); }\n",
    });
    const branchSync = await buildOrSyncIndex(project, deps);
    expect(branchSync.mode).toBe("incremental");
    const afterSwitch = readDb(project);

    const freshBranch = tempDir();
    writeSource(freshBranch, {
      "x.ts": "export function omega() { return 42; }\n",
      "y.ts": "import { omega } from './x';\nexport function psi() { return omega(); }\n",
    });
    await buildOrSyncIndex(freshBranch, { ...deps, forceFull: true });
    const freshBranchState = readDb(freshBranch);
    expect(afterSwitch.files).toEqual(freshBranchState.files);
    expect(afterSwitch.nodes).toEqual(freshBranchState.nodes);
    expect(afterSwitch.edges).toEqual(freshBranchState.edges);
  }, 60_000);
});