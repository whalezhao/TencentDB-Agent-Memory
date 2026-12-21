import { afterEach, describe, expect, it, vi } from "vitest";

import { AutoSyncScheduler, type AutoSyncConfig } from "./auto-sync-scheduler.js";
import type { CodeGraphService } from "./code-graph-service.js";
import type { CodeGraphRow, IKnowledgeStore } from "./types.js";

function makeRow(id: string, commitHash: string | null): CodeGraphRow {
  return {
    code_graph_id: id,
    service_id: "svc-1",
    team_id: "team-1",
    repo_name: id,
    repo_url: `https://example.com/${id}.git`,
    branch: "main",
    commit_hash: commitHash,
    owner_user_id: "u1",
    user_id: "u1",
    agent_id: null,
    task_id: null,
    visibility: "team",
    status: "ready",
    internal_status: null,
    sync_error: null,
    stats_json: null,
    service_url: null,
    summary: null,
    version: 1,
    last_sync_at: null,
    created_at: new Date(0).toISOString(),
    updated_at: new Date(0).toISOString(),
    deleted_at: null,
  };
}

function makeHarness(
  rows: CodeGraphRow[],
  opts?: {
    resolveRemoteHead?: (row: CodeGraphRow) => Promise<string | null>;
    config?: Partial<AutoSyncConfig>;
  },
) {
  const rowMap = new Map(rows.map((r) => [r.code_graph_id, r]));
  const store = {
    listSyncedCodeGraphs: vi.fn(() => rows.map((r) => ({
      code_graph_id: r.code_graph_id,
      service_id: r.service_id,
      team_id: r.team_id,
    }))),
    getCodeGraph: vi.fn((serviceId: string, teamId: string, id: string) => {
      const row = rowMap.get(id);
      return row && row.service_id === serviceId && row.team_id === teamId ? row : null;
    }),
    updateCodeGraphStatus: vi.fn(),
    appendCodeGraphAudit: vi.fn(),
    deleteCodeGraph: vi.fn(),
  } as unknown as IKnowledgeStore;

  const sync = vi.fn((serviceId: string, teamId: string, id: string) => {
    const row = rowMap.get(id);
    return row ? { kind: "ok" as const, row } : { kind: "not_found" as const };
  });
  const cgService = { sync } as unknown as CodeGraphService;

  const config: AutoSyncConfig = {
    enabled: true,
    scanIntervalMs: 60 * 60 * 1000,
    maxConcurrentSyncs: 1,
    startupStaggerWindowMs: 1000,
    ...opts?.config,
  };

  const scheduler = new AutoSyncScheduler({
    store,
    cgService,
    config,
    resolveRemoteHead: opts?.resolveRemoteHead,
  });
  return { scheduler, store, cgService, sync };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("AutoSyncScheduler remote change detection", () => {
  it("skips enqueue when remote HEAD equals commit_hash (no state/version/audit/callback)", async () => {
    vi.useFakeTimers();
    const rows = [
      makeRow("cg-1", "aaaaaaaaaaaa"),
      makeRow("cg-2", "bbbbbbbbbbbb"),
      makeRow("cg-3", "cccccccccccc"),
    ];
    const fullSha: Record<string, string> = {
      "cg-1": "aaaaaaaaaaaaffffffffffffffffffffffffff",
      "cg-2": "bbbbbbbbbbbb0000000000000000000000000000",
      "cg-3": "cccccccccccc1111111111111111111111111111",
    };
    const resolveRemoteHead = vi.fn(async (row: CodeGraphRow) => fullSha[row.code_graph_id]);
    const { scheduler, store, sync } = makeHarness(rows, { resolveRemoteHead });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(30_000 + 1_500);

    expect(resolveRemoteHead).toHaveBeenCalledTimes(3);
    expect(sync).not.toHaveBeenCalled();
    expect(store.updateCodeGraphStatus).not.toHaveBeenCalled();
    expect(store.appendCodeGraphAudit).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it("enqueues only changed repos with trigger=auto", async () => {
    vi.useFakeTimers();
    const rows = [makeRow("cg-1", "aaaaaaaaaaaa"), makeRow("cg-2", "bbbbbbbbbbbb")];
    const resolveRemoteHead = vi.fn(async (row: CodeGraphRow) =>
      row.code_graph_id === "cg-2" ? "dddddddddddd9999999999999999999999999999" : row.commit_hash,
    );
    const { scheduler, sync } = makeHarness(rows, { resolveRemoteHead });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(30_000 + 1_500);

    expect(resolveRemoteHead).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledWith("svc-1", "team-1", "cg-2", undefined, { trigger: "auto" });
    scheduler.stop();
  });

  it("treats detection failures conservatively (warn + normal sync)", async () => {
    vi.useFakeTimers();
    const rows = [makeRow("cg-1", "aaaaaaaaaaaa")];
    const resolveRemoteHead = vi.fn(async () => {
      throw new Error("network timeout");
    });
    const { scheduler, sync } = makeHarness(rows, { resolveRemoteHead });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(30_000 + 1_000);

    expect(resolveRemoteHead).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledWith("svc-1", "team-1", "cg-1", undefined, { trigger: "auto" });
    scheduler.stop();
  });

  it("treats null remote head as unknown and syncs conservatively", async () => {
    vi.useFakeTimers();
    const rows = [makeRow("cg-1", "aaaaaaaaaaaa")];
    const resolveRemoteHead = vi.fn(async () => null);
    const { scheduler, sync } = makeHarness(rows, { resolveRemoteHead });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(30_000 + 1_000);

    expect(sync).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it("spreads startup scan across the stagger window instead of enqueueing all at once", async () => {
    vi.useFakeTimers();
    const rows = Array.from({ length: 5 }, (_, i) => makeRow(`cg-${i}`, `00000000000${i}`));
    let counter = 0;
    const resolveRemoteHead = vi.fn(async () => `ffffffffffff${String(counter++).padStart(4, "0")}`);
    const { scheduler, sync } = makeHarness(rows, {
      resolveRemoteHead,
      config: { startupStaggerWindowMs: 5000 },
    });

    scheduler.start();
    // 30s startup timer fires; only the first target (delay 0) should be due.
    await vi.advanceTimersByTimeAsync(30_000 + 200);
    expect(sync.mock.calls.length).toBeLessThan(rows.length);
    expect(sync.mock.calls.length).toBeLessThanOrEqual(1);

    // After the whole window (+ worker poll), all 5 are processed.
    await vi.advanceTimersByTimeAsync(5_000 + 1_000);
    expect(sync).toHaveBeenCalledTimes(5);
    scheduler.stop();
  });
});