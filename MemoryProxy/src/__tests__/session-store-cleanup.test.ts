import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetDbForTests, getDb } from "../db/index.js";
import { getSessionRepo, __resetSessionRepoForTests } from "../db/sessionRepo.js";
import {
  DEFAULT_CLEANUP_INTERVAL_MS,
  SessionStore,
  __resetSessionStoreForTests,
  configureSessionStore,
  getSessionStore,
} from "../session/store.js";
import type { SessionInitState } from "../session/types.js";

const TTL_MS = 60_000;
const IDLE_MS = 10 * 60_000;

let tmpDir: string;

function initializedState(keyId: string): SessionInitState {
  return {
    status: "initialized",
    keyId,
    startedAt: Date.now(),
    attemptCount: 0,
    bypassed: false,
    sessionInfo: {
      session_id: "sess",
      user_id: "u1",
      team_id: "t1",
      agent_id: "a1",
      task_id: "task1",
      created_at: new Date().toISOString(),
    },
    userId: "u1",
    agentDetail: null,
    taskDetail: null,
  };
}

function pendingState(keyId: string): SessionInitState {
  return {
    status: "pending_asset_confirm",
    keyId,
    startedAt: Date.now(),
    attemptCount: 0,
    userId: "u1",
  };
}

const IDENTITY = {
  userId: "u1",
  agentSource: "claude-code",
  sessionId: "sess",
  spaceId: "sp1",
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-store-test-"));
  process.env.PROXY_DB_PATH = path.join(tmpDir, "proxy.db");
  __resetDbForTests();
  __resetSessionRepoForTests();
  __resetSessionStoreForTests();
});

afterEach(() => {
  __resetSessionStoreForTests();
  __resetSessionRepoForTests();
  __resetDbForTests();
  vi.useRealTimers();
  delete process.env.PROXY_DB_PATH;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("SessionStore initialized entry cleanup", () => {
  it("evicts idle initialized entries from L1 but keeps their L2a row", async () => {
    const repo = getSessionRepo();
    const store = new SessionStore(TTL_MS, repo, undefined, IDLE_MS);
    const key = "claude-code:sess";

    store.bind(key, IDENTITY);
    await store.set(key, initializedState(key));
    expect(await repo.getBySessionId("sp1", "u1", "claude-code", "sess")).not.toBeNull();
    const db = getDb()!;
    expect(
      (db.prepare("SELECT COUNT(*) AS c FROM sessions").get() as { c: number }).c,
    ).toBe(1);

    vi.advanceTimersByTime(IDLE_MS + 1);
    expect(store.cleanup()).toBe(1);

    expect(store.get(key)).toBeUndefined();
    expect(store.getBoundIdentity(key)).toBeUndefined();
    expect(await repo.getBySessionId("sp1", "u1", "claude-code", "sess")).not.toBeNull();
    expect(
      (db.prepare("SELECT COUNT(*) AS c FROM sessions").get() as { c: number }).c,
    ).toBe(1);
  });

  it("keeps initialized entries that are still active", async () => {
    const repo = getSessionRepo();
    const store = new SessionStore(TTL_MS, repo, undefined, IDLE_MS);
    const key = "claude-code:sess";

    store.bind(key, IDENTITY);
    await store.set(key, initializedState(key));

    vi.advanceTimersByTime(IDLE_MS - 1);
    expect(store.get(key)?.status).toBe("initialized"); // refreshes lastAccess

    vi.advanceTimersByTime(IDLE_MS - 1);
    expect(store.cleanup()).toBe(0);
    expect(store.get(key)?.status).toBe("initialized");
    expect(store.getBoundIdentity(key)).toEqual(IDENTITY);
    expect(await repo.getBySessionId("sp1", "u1", "claude-code", "sess")).not.toBeNull();
  });

  it("still evicts expired pending entries and their rows", async () => {
    const repo = getSessionRepo();
    const store = new SessionStore(TTL_MS, repo, undefined, IDLE_MS);
    const key = "claude-code:sess";

    store.bind(key, IDENTITY);
    await store.set(key, pendingState(key));

    vi.advanceTimersByTime(TTL_MS + 1);
    expect(store.cleanup()).toBe(1);
    expect(store.get(key)).toBeUndefined();
    expect(store.getBoundIdentity(key)).toBeUndefined();
    expect(await repo.getBySessionId("sp1", "u1", "claude-code", "sess")).toBeNull();
  });

  it("drops expired pending entry, identity and row on get()", async () => {
    const repo = getSessionRepo();
    const store = new SessionStore(TTL_MS, repo, undefined, IDLE_MS);
    const key = "claude-code:sess";

    store.bind(key, IDENTITY);
    await store.set(key, pendingState(key));

    vi.advanceTimersByTime(TTL_MS + 1);
    expect(store.get(key)).toBeUndefined();
    expect(store.getBoundIdentity(key)).toBeUndefined();
    expect(await repo.getBySessionId("sp1", "u1", "claude-code", "sess")).toBeNull();
  });

  it("prunes orphan stale pending rows by updated_at", async () => {
    const repo = getSessionRepo();
    const key = "claude-code:sess";
    await repo.upsert("sp1", "u1", "claude-code", "sess", pendingState(key));
    getDb()!
      .prepare("UPDATE sessions SET updated_at = ?")
      .run(Date.now() - TTL_MS - 1);

    const store = new SessionStore(TTL_MS, repo, undefined, IDLE_MS);
    expect(store.cleanup()).toBe(0);
    expect(await repo.getBySessionId("sp1", "u1", "claude-code", "sess")).toBeNull();
  });

  it("hydrateFromDb seeds lastAccess from row updated_at and evicts stale L1 on cleanup", async () => {
    const repo = getSessionRepo();
    const key = "claude-code:sess";
    await repo.upsert("sp1", "u1", "claude-code", "sess", initializedState(key));
    getDb()!
      .prepare("UPDATE sessions SET updated_at = ?")
      .run(Date.now() - IDLE_MS - 1);

    const store = new SessionStore(TTL_MS, repo, undefined, IDLE_MS);
    expect(await store.hydrateFromDb()).toBe(1);
    expect(store.getBoundIdentity(key)).toEqual(IDENTITY);
    expect(store.cleanup()).toBe(1);
    expect(store.get(key)).toBeUndefined();
    expect(store.getBoundIdentity(key)).toBeUndefined();
    expect(await repo.getBySessionId("sp1", "u1", "claude-code", "sess")).not.toBeNull();
  });

  it("wires periodic cleanup on the singleton session store", async () => {
    const repo = getSessionRepo();
    configureSessionStore({ idleTtlMs: 1_000 });
    const store = getSessionStore();
    await Promise.resolve(); // let hydrateFromDb settle

    const key = "claude-code:sess";
    store.bind(key, IDENTITY);
    await store.set(key, initializedState(key));

    const spy = vi.spyOn(store, "cleanup");
    vi.advanceTimersByTime(DEFAULT_CLEANUP_INTERVAL_MS + 1_000);

    expect(spy).toHaveBeenCalled();
    expect(store.get(key)).toBeUndefined();
    expect(await repo.getBySessionId("sp1", "u1", "claude-code", "sess")).not.toBeNull();
  });
});
