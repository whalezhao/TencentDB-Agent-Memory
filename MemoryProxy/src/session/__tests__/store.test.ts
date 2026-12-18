/**
 * Regression tests for issue #2188: L1 session cache cross-identity leakage.
 *
 * SessionStore L1 is keyed by `${agentSource}:${sessionKey}` only, so two
 * identities can collide on the same key. get() must treat mismatched entries
 * as a miss without deleting them, legacy states without identity fields stay
 * readable, and user-mismatch recovery must not delete another identity's L2b
 * binding.
 */
import { describe, expect, it, vi } from "vitest";
import { SessionStore, type SessionIdentity } from "../store.js";
import type { SessionInitState } from "../types.js";
import type { SessionRepo } from "../../db/sessionRepo.js";
import type { BindingRepo, SessionBinding } from "../../db/binding-repo.js";

const KEY = "claude-code:sess-1";

const IDENTITY_A: SessionIdentity = {
  userId: "user-a",
  agentSource: "claude-code",
  sessionId: "sess-1",
  spaceId: "space-1",
};

function initializedState(
  overrides: Partial<SessionInitState> = {},
): SessionInitState {
  return {
    status: "initialized",
    keyId: "sess-1",
    startedAt: Date.now(),
    attemptCount: 0,
    userId: "user-a",
    sessionInfo: {
      session_id: "sess-1",
      team_id: "team-1",
      agent_id: "agent-1",
      user_id: "user-a",
      task_id: "task-1",
      user_key: "sk-user-a",
      space_id: "space-1",
    },
    agentDetail: { id: "agent-1", name: "Agent 1" },
    taskDetail: { id: "task-1", name: "Task 1" },
    ...overrides,
  };
}

function makeBindingRepo(binding: SessionBinding | null) {
  const getBinding = vi.fn(async () => binding);
  const putBinding = vi.fn(async () => {});
  const deleteBinding = vi.fn(async () => {});
  const touchLastSeen = vi.fn(async () => {});
  const repo: BindingRepo = {
    getBinding,
    putBinding,
    deleteBinding,
    touchLastSeen,
  };
  return { repo, getBinding, putBinding, deleteBinding, touchLastSeen };
}

describe("SessionStore L1 identity isolation", () => {
  it("ignores a cached state for a different userId without deleting it", async () => {
    const store = new SessionStore();
    const stateA = initializedState();
    store.bind(KEY, IDENTITY_A);
    await store.set(KEY, stateA);

    const identityB: SessionIdentity = { ...IDENTITY_A, userId: "user-b" };
    store.bind(KEY, identityB);
    expect(store.get(KEY)).toBeUndefined();
    expect(await store.getOrRecover(KEY, identityB, {})).toBeUndefined();

    // The entry still belongs to A and must not have been deleted.
    store.bind(KEY, IDENTITY_A);
    expect(store.get(KEY)).toEqual(stateA);
  });

  it("ignores a cached state for a different spaceId without deleting it", async () => {
    const store = new SessionStore();
    const stateA = initializedState();
    store.bind(KEY, IDENTITY_A);
    await store.set(KEY, stateA);

    const identityB: SessionIdentity = { ...IDENTITY_A, spaceId: "space-2" };
    store.bind(KEY, identityB);
    expect(store.get(KEY)).toBeUndefined();
    expect(await store.getOrRecover(KEY, identityB, {})).toBeUndefined();

    store.bind(KEY, IDENTITY_A);
    expect(store.get(KEY)).toEqual(stateA);
  });

  it("treats a sessionInfo.user_id mismatch as a miss", async () => {
    const store = new SessionStore();
    const stateA = initializedState({
      userId: undefined,
      sessionInfo: {
        session_id: "sess-1",
        team_id: "team-1",
        agent_id: "agent-1",
        user_id: "user-a",
        space_id: "space-1",
      },
    });
    store.bind(KEY, IDENTITY_A);
    await store.set(KEY, stateA);

    store.bind(KEY, { ...IDENTITY_A, userId: "user-b" });
    expect(store.get(KEY)).toBeUndefined();
  });

  it("keeps legacy states without identity fields readable", async () => {
    const store = new SessionStore();
    const legacyBypass: SessionInitState = {
      status: "initialized",
      keyId: "sess-1",
      startedAt: Date.now(),
      attemptCount: 0,
      bypassed: true,
      sessionInfo: null,
      agentDetail: null,
      taskDetail: null,
    };
    store.bind(KEY, IDENTITY_A);
    await store.set(KEY, legacyBypass);
    expect(store.get(KEY)).toEqual(legacyBypass);

    const identityB: SessionIdentity = {
      ...IDENTITY_A,
      userId: "user-b",
      spaceId: "space-2",
    };
    store.bind(KEY, identityB);
    expect(store.get(KEY)).toEqual(legacyBypass);
  });

  it("does not inherit reset flags from another identity's cached state", async () => {
    const store = new SessionStore();
    store.bind(KEY, IDENTITY_A);
    await store.set(KEY, initializedState({ resetFlow: true, resetEpoch: 123 }));

    const identityB: SessionIdentity = { ...IDENTITY_A, userId: "user-b" };
    store.bind(KEY, identityB);
    await store.set(KEY, initializedState({ userId: "user-b", sessionInfo: {
      session_id: "sess-1",
      team_id: "team-1",
      agent_id: "agent-1",
      user_id: "user-b",
      space_id: "space-1",
    } }));

    const stateB = store.get(KEY);
    expect(stateB?.resetFlow).toBeUndefined();
    expect(stateB?.resetEpoch).toBeUndefined();
  });
});

describe("SessionStore recovery identity mismatch", () => {
  it("refuses a mismatched L2b binding without deleting it", async () => {
    const binding: SessionBinding = {
      outcome: "initialized",
      userId: "user-a",
      teamId: "team-1",
      agentId: "agent-1",
      taskId: "task-1",
      agentSource: "claude-code",
    };
    const { repo, deleteBinding, putBinding } = makeBindingRepo(binding);
    const store = new SessionStore(undefined, undefined, repo);

    const identityB: SessionIdentity = { ...IDENTITY_A, userId: "user-b" };
    const recovered = await store.getOrRecover(KEY, identityB, {});
    expect(recovered).toBeUndefined();
    expect(deleteBinding).not.toHaveBeenCalled();
    expect(putBinding).not.toHaveBeenCalled();
  });

  it("ignores a mismatched L2a row and does not delete it or any L2b binding", async () => {
    const stateA = initializedState();
    const getBySessionId = vi.fn(async () => stateA);
    const deleteBySessionId = vi.fn();
    const sessionRepo: SessionRepo = {
      upsert: vi.fn(async () => {}),
      getBySessionId,
      deleteBySessionId,
      loadAllInitialized: vi.fn(async () => []),
    };
    const binding: SessionBinding = {
      outcome: "initialized",
      userId: "user-a",
      agentId: "agent-1",
      taskId: "task-1",
    };
    const { repo: bindingRepo, deleteBinding } = makeBindingRepo(binding);
    const store = new SessionStore(undefined, sessionRepo, bindingRepo);

    const identityB: SessionIdentity = { ...IDENTITY_A, userId: "user-b" };
    const recovered = await store.getOrRecover(KEY, identityB, {});
    expect(recovered).toBeUndefined();
    expect(deleteBySessionId).not.toHaveBeenCalled();
    expect(deleteBinding).not.toHaveBeenCalled();

    // The mismatched L2a row must not have been promoted into L1.
    store.bind(KEY, identityB);
    expect(store.get(KEY)).toBeUndefined();
  });
});
