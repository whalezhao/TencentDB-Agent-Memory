import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TdaiClient } from "../client.js";
import type { TdaiIdentity, TdaiMessage } from "../types.js";
import {
  TdaiUserDedup,
  TDAI_USER_DEDUP_TTL_MS,
  recordTdaiTurn,
  resetTdaiUserDedupForTest,
} from "../recorder.js";

const BASE_TIME = 1_700_000_000_000;

function makeIdentity(overrides: Partial<TdaiIdentity> = {}): TdaiIdentity {
  return {
    teamId: "team-1",
    userId: "user-1",
    agentId: "agent-1",
    sessionId: "session-1",
    taskId: "task-1",
    ...overrides,
  };
}

function makeClient() {
  const calls: Array<{ identity: TdaiIdentity; messages: TdaiMessage[] }> = [];
  const addConversation = vi.fn(async (identity: TdaiIdentity, messages: TdaiMessage[]) => {
    calls.push({ identity, messages: messages.map((m) => ({ ...m })) });
  });
  return { client: { addConversation } as unknown as TdaiClient, addConversation, calls };
}

async function record(
  client: TdaiClient,
  content = "hello",
  assistant: string | null = "reply",
  identity = makeIdentity(),
  opts?: { bypassDedup?: boolean },
) {
  await recordTdaiTurn(client, identity, { role: "user", content }, assistant, opts);
}

describe("recordTdaiTurn L0 user dedup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    resetTdaiUserDedupForTest();
  });

  afterEach(() => {
    resetTdaiUserDedupForTest();
    vi.useRealTimers();
  });

  it("writes user + assistant on first turn", async () => {
    const { client, calls } = makeClient();
    await record(client);
    expect(calls).toHaveLength(1);
    expect(calls[0].messages).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "reply" },
    ]);
  });

  it("writes user only when assistant content is absent", async () => {
    const { client, calls } = makeClient();
    await record(client, "hello", null);
    expect(calls[0].messages).toEqual([{ role: "user", content: "hello" }]);
  });

  it("degrades repeated user content to assistant-only", async () => {
    const { client, calls } = makeClient();
    await record(client, "hello", "reply-1");
    await record(client, "hello", "reply-2");
    expect(calls).toHaveLength(2);
    expect(calls[0].messages[0]).toEqual({ role: "user", content: "hello" });
    expect(calls[1].messages).toEqual([{ role: "assistant", content: "reply-2" }]);
  });

  it("does not write user again for different assistant on same upstream turn", async () => {
    const { client, calls } = makeClient();
    await record(client, "hello", "first");
    await record(client, "hello", "second");
    await record(client, "hello", "third");
    expect(calls.map((c) => c.messages.some((m) => m.role === "user"))).toEqual([true, false, false]);
  });

  it("dedups only within the same partition (team/user/agent/session/task)", async () => {
    const { client, calls } = makeClient();
    await record(client, "hello", "r", makeIdentity());
    await record(client, "hello", "r", makeIdentity({ teamId: "team-2" }));
    await record(client, "hello", "r", makeIdentity({ userId: "user-2" }));
    await record(client, "hello", "r", makeIdentity({ agentId: "agent-2" }));
    await record(client, "hello", "r", makeIdentity({ sessionId: "session-2" }));
    await record(client, "hello", "r", makeIdentity({ taskId: "task-2" }));
    expect(calls.every((c) => c.messages[0].role === "user")).toBe(true);
  });

  it("treats expired window as a new user write", async () => {
    const { client, calls } = makeClient();
    await record(client, "hello", "r1");
    vi.advanceTimersByTime(TDAI_USER_DEDUP_TTL_MS);
    await record(client, "hello", "r2");
    expect(calls[1].messages).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "r2" },
    ]);
  });

  it("keeps deduping while hits slide the window forward", async () => {
    const { client, calls } = makeClient();
    await record(client, "hello", "r1");
    // t=8min: hit refreshes window to t=18min
    vi.advanceTimersByTime(8 * 60 * 1000);
    await record(client, "hello", "r2");
    expect(calls[1].messages).toEqual([{ role: "assistant", content: "r2" }]);
    // t=15min: beyond original 10min deadline, but inside refreshed window
    vi.advanceTimersByTime(7 * 60 * 1000);
    await record(client, "hello", "r3");
    expect(calls[2].messages).toEqual([{ role: "assistant", content: "r3" }]);
    // t=25min+1: window refreshed at t=15min expired -> user written again
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    await record(client, "hello", "r4");
    expect(calls[3].messages[0]).toEqual({ role: "user", content: "hello" });
  });

  it("does not register when addConversation fails (retry keeps user)", async () => {
    const addConversation = vi.fn()
      .mockRejectedValueOnce(new Error("HTTP 503"))
      .mockResolvedValue(undefined);
    const client = { addConversation } as unknown as TdaiClient;

    await expect(record(client, "hello", "r1")).rejects.toThrow("HTTP 503");
    await record(client, "hello", "r2");
    expect(addConversation).toHaveBeenCalledTimes(2);
    expect(addConversation.mock.calls[1][1]).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "r2" },
    ]);
  });

  it("does not slide the window when the assistant-only write fails", async () => {
    const addConversation = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("HTTP 503"))
      .mockResolvedValue(undefined);
    const client = { addConversation } as unknown as TdaiClient;

    await record(client, "hello", "r1");
    vi.advanceTimersByTime(8 * 60 * 1000);
    await expect(record(client, "hello", "r2")).rejects.toThrow("HTTP 503");
    // t=15min: failed hit must not have refreshed the t=0 deadline
    vi.advanceTimersByTime(7 * 60 * 1000);
    await record(client, "hello", "r3");
    expect(addConversation.mock.calls[2][1][0]).toEqual({ role: "user", content: "hello" });
  });

  it("keeps multiple hash slots so alternating sub-agent contents still dedup", async () => {
    const { client, calls } = makeClient();
    await record(client, "task A", "r");
    await record(client, "task B", "r");
    await record(client, "task A", "r");
    await record(client, "task B", "r");
    expect(calls.map((c) => c.messages[0].role)).toEqual(["user", "user", "assistant", "assistant"]);
  });

  it("refreshes an existing slot without duplicating it", async () => {
    const { client, addConversation } = makeClient();
    await record(client, "hello", "r1");
    await record(client, "hello", "r2");
    await record(client, "hello", "r3");
    expect(addConversation).toHaveBeenCalledTimes(3);
    expect(addConversation.mock.calls[2][1]).toEqual([{ role: "assistant", content: "r3" }]);
  });

  it("evicts the oldest hash slot when a session exceeds its slot capacity", async () => {
    const { client, calls } = makeClient();
    for (let i = 0; i < 9; i++) {
      await record(client, `msg-${i}`, "r");
    }
    expect(calls).toHaveLength(9);
    // msg-0 fell out of the 8-slot window; msg-1 is still remembered
    await record(client, "msg-1", "r");
    await record(client, "msg-0", "r");
    expect(calls[9].messages[0].role).toBe("assistant");
    expect(calls[10].messages[0].role).toBe("user");
  });

  it("bypassDedup writes user every time without touching dedup state", async () => {
    const { client, calls } = makeClient();
    await record(client, "hello", "r1", makeIdentity(), { bypassDedup: true });
    await record(client, "hello", "r2", makeIdentity(), { bypassDedup: true });
    expect(calls.map((c) => c.messages[0].role)).toEqual(["user", "user"]);
    // bypass did not register anything -> a normal turn still writes user
    await record(client, "hello", "r3");
    expect(calls[2].messages[0].role).toBe("user");
    // ...and the normal turn did register -> next normal turn is assistant-only
    await record(client, "hello", "r4");
    expect(calls[3].messages).toEqual([{ role: "assistant", content: "r4" }]);
  });

  it("skips addConversation when a duplicate has no assistant content", async () => {
    const { client, addConversation } = makeClient();
    await record(client, "hello", "r1");
    await record(client, "hello", null);
    expect(addConversation).toHaveBeenCalledTimes(1);
  });
});

describe("TdaiUserDedup capacity governance", () => {
  it("purges expired sessions before evicting the oldest inserted session", () => {
    const dedup = new TdaiUserDedup({
      ttlMs: 10 * 60 * 1000,
      maxHashesPerSession: 8,
      maxSessions: 2,
      now: () => fakeNow,
    });
    let fakeNow = 0;

    dedup.markWritten("session-A", "hash-A"); // inserted oldest; expires at 10
    fakeNow = 5 * 60 * 1000;
    dedup.markWritten("session-B", "hash-B"); // expires at 15
    fakeNow = 9 * 60 * 1000;
    dedup.markWritten("session-A", "hash-A"); // refresh A to expire at 19

    fakeNow = 16 * 60 * 1000; // B expired, A still alive (inserted earlier)
    dedup.markWritten("session-C", "hash-C");

    fakeNow = 16 * 60 * 1000;
    expect(dedup.has("session-A", "hash-A")).toBe(true);
    expect(dedup.has("session-B", "hash-B")).toBe(false);
    expect(dedup.has("session-C", "hash-C")).toBe(true);
  });

  it("evicts the oldest inserted session when over capacity and nothing is expired", () => {
    const dedup = new TdaiUserDedup({
      maxSessions: 2,
      now: () => 0,
    });
    dedup.markWritten("session-A", "hash-A");
    dedup.markWritten("session-B", "hash-B");
    dedup.markWritten("session-C", "hash-C");
    expect(dedup.has("session-A", "hash-A")).toBe(false);
    expect(dedup.has("session-B", "hash-B")).toBe(true);
    expect(dedup.has("session-C", "hash-C")).toBe(true);
  });

  it("clears expired slots before evicting the oldest slot in a session", () => {
    let fakeNow = 0;
    const dedup = new TdaiUserDedup({
      ttlMs: 10 * 60 * 1000,
      maxHashesPerSession: 2,
      now: () => fakeNow,
    });
    dedup.markWritten("session-A", "hash-A"); // inserted oldest, expires at 10
    fakeNow = 1 * 60 * 1000;
    dedup.markWritten("session-A", "hash-B"); // expires at 11
    fakeNow = 9 * 60 * 1000;
    dedup.markWritten("session-A", "hash-A"); // refresh A to expire at 19
    fakeNow = 12 * 60 * 1000; // B expired, A still valid (oldest insertion)
    dedup.markWritten("session-A", "hash-C");
    expect(dedup.has("session-A", "hash-A")).toBe(true);
    expect(dedup.has("session-A", "hash-B")).toBe(false);
    expect(dedup.has("session-A", "hash-C")).toBe(true);
  });
});
