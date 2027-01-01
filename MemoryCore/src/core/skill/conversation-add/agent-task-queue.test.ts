/**
 * LocalSkillAgentTaskQueue extract-lock 回归测试。
 *
 * 重点覆盖 issue #2236: 锁过期后旧句柄调用 renewExtractLock 必须返回 false,
 * 且该 agent 可被新的调用方重新 acquireExtractLock。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LocalSkillAgentTaskQueue,
  type AgentTuple,
} from "./agent-task-queue.js";

const AGENT: AgentTuple = {
  instance_id: "inst-1",
  space_id: "space-1",
  user_id: "user-1",
  team_id: "team-1",
  agent_id: "agent-1",
};

describe("LocalSkillAgentTaskQueue — extract lock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("未过期时续租返回 true 并延长锁有效期", async () => {
    const q = new LocalSkillAgentTaskQueue();
    const ttlMs = 1_000;
    const handle = await q.acquireExtractLock(AGENT, ttlMs);
    expect(handle).not.toBeNull();

    // 距原过期还剩 100ms 时续租 5s
    vi.advanceTimersByTime(900);
    await expect(q.renewExtractLock(handle!, 5_000)).resolves.toBe(true);

    // 原过期点已过, 但续租后的新过期点未到: 仍不可被他人抢占
    vi.advanceTimersByTime(200);
    await expect(q.acquireExtractLock(AGENT, ttlMs)).resolves.toBeNull();

    // 新过期点 (t=900+5000) 之后可被抢占
    vi.advanceTimersByTime(4_901);
    const next = await q.acquireExtractLock(AGENT, ttlMs);
    expect(next).not.toBeNull();
    expect(next!.token).not.toBe(handle!.token);
  });

  it("锁过期后 renewExtractLock 返回 false, 且同一 agent 可被新调用方 acquire 成功", async () => {
    const q = new LocalSkillAgentTaskQueue();
    const handle = await q.acquireExtractLock(AGENT, 1_000);
    expect(handle).not.toBeNull();

    // 越过过期点 (expireAt <= Date.now() 即视为过期)
    vi.advanceTimersByTime(1_001);
    await expect(q.renewExtractLock(handle!, 1_000)).resolves.toBe(false);

    // 新调用方能成功获取该 agent 的锁
    const next = await q.acquireExtractLock(AGENT, 1_000);
    expect(next).not.toBeNull();
    expect(next!.token).not.toBe(handle!.token);

    // 旧句柄无法再续租, 也无法释放新持有者的锁
    await expect(q.renewExtractLock(handle!, 1_000)).resolves.toBe(false);
    await q.releaseExtractLock(handle!);
    await expect(q.renewExtractLock(next!, 1_000)).resolves.toBe(true);
  });

  it("恰好在过期时刻 renewExtractLock 返回 false", async () => {
    const q = new LocalSkillAgentTaskQueue();
    const handle = await q.acquireExtractLock(AGENT, 1_000);
    expect(handle).not.toBeNull();

    vi.advanceTimersByTime(1_000);
    await expect(q.renewExtractLock(handle!, 1_000)).resolves.toBe(false);
  });

  it("锁不存在或 token 不匹配时 renewExtractLock 返回 false", async () => {
    const q = new LocalSkillAgentTaskQueue();
    const handle = await q.acquireExtractLock(AGENT, 1_000);
    expect(handle).not.toBeNull();

    await expect(
      q.renewExtractLock({ key: handle!.key, token: "wrong-token" }, 1_000),
    ).resolves.toBe(false);

    await q.releaseExtractLock(handle!);
    await expect(q.renewExtractLock(handle!, 1_000)).resolves.toBe(false);
  });
});
