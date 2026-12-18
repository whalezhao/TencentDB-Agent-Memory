import { createHash } from "node:crypto";
import type { TdaiClient } from "./client.js";
import type { TdaiIdentity, TdaiMessage } from "./types.js";
import { extractUserQueryText } from "../common/user-query-extractor.js";

/**
 * 从最后一条 user 消息中抽取「真正的用户提问」，写入 L0。
 *
 * 背景：CodeBuddy / Claude Code / DSH 等编码 agent 的 user 消息里除了真实问题，
 * 还塞了大量 harness 上下文（<additional_data>、current_time、<system_reminder>、
 * DSH 的 `Current runtime context.` 快照等）。如果把整条消息原样写进 L0，记忆
 * 会被这些噪声污染，而且每轮都不一样、检索价值极低。因此这里只保留真实提问。
 *
 * 抽取算法在 `common/user-query-extractor.ts` 内实现（tdai / mem-command /
 * codebuddy adapter 共用同一份，避免语义漂移）；本模块只负责"取最后一条
 * user message → 抽 query 文本 → 组装 TdaiMessage"这几步。
 */

// 保留 re-export，避免下游（含单测）import 路径变化引发一次性大改。
export { extractUserQueryText };

/** L0 user 内容去重窗口：同一分区内相同 user 内容 10 分钟内只写一次。 */
export const TDAI_USER_DEDUP_TTL_MS = 10 * 60 * 1000;
/** 每分区保留的最近 user 哈希槽数量（防并行子代理交替覆盖）。 */
export const TDAI_USER_DEDUP_MAX_HASHES_PER_SESSION = 8;
/** 全局 session 分区上限，超限先清过期再按插入序淘汰最旧。 */
export const TDAI_USER_DEDUP_MAX_SESSIONS = 4096;

interface UserHashSlot {
  hash: string;
  /** 滑动窗口过期时间；命中后刷新。 */
  expiresAt: number;
}

export interface TdaiUserDedupOptions {
  ttlMs?: number;
  maxHashesPerSession?: number;
  maxSessions?: number;
  now?: () => number;
}

/**
 * agentic 一轮会触发多次上游请求（工具回合），每次都用同一条 user 消息。
 * 这里按写入分区键记最近 N 个 user 内容 sha256：命中则本次只补写 assistant，
 * 避免 L0 被同一 user 重复刷屏。
 *
 * 注意：只有 addConversation 成功后才可调用 markWritten；写入失败不登记，
 * 保住 pending-writes 的「宁可重复也不要丢」语义。
 */
export class TdaiUserDedup {
  private readonly ttlMs: number;
  private readonly maxHashesPerSession: number;
  private readonly maxSessions: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, UserHashSlot[]>();

  constructor(opts: TdaiUserDedupOptions = {}) {
    this.ttlMs = opts.ttlMs ?? TDAI_USER_DEDUP_TTL_MS;
    this.maxHashesPerSession = opts.maxHashesPerSession ?? TDAI_USER_DEDUP_MAX_HASHES_PER_SESSION;
    this.maxSessions = opts.maxSessions ?? TDAI_USER_DEDUP_MAX_SESSIONS;
    this.now = opts.now ?? (() => Date.now());
  }

  /** 窗口内是否已写过该 user 内容。只读判定（仅顺带清理过期槽，不刷新时间戳）。 */
  has(partitionKey: string, hash: string): boolean {
    const slots = this.sessions.get(partitionKey);
    if (!slots) return false;
    const now = this.now();
    this.dropExpired(slots, now);
    if (slots.length === 0) {
      this.sessions.delete(partitionKey);
      return false;
    }
    return slots.some((slot) => slot.hash === hash);
  }

  /** addConversation 成功后登记；命中则滑动刷新过期时间。 */
  markWritten(partitionKey: string, hash: string): void {
    const now = this.now();
    let slots = this.sessions.get(partitionKey);
    if (slots) {
      this.dropExpired(slots, now);
      if (slots.length === 0) {
        this.sessions.delete(partitionKey);
        slots = undefined;
      }
    }
    if (!slots) {
      this.makeRoomForSession(now);
      this.sessions.set(partitionKey, [{ hash, expiresAt: now + this.ttlMs }]);
      return;
    }
    const existing = slots.find((slot) => slot.hash === hash);
    if (existing) {
      existing.expiresAt = now + this.ttlMs;
      return;
    }
    if (slots.length >= this.maxHashesPerSession) slots.shift();
    slots.push({ hash, expiresAt: now + this.ttlMs });
  }

  /** 清空内部状态（测试用）。 */
  reset(): void {
    this.sessions.clear();
  }

  private dropExpired(slots: UserHashSlot[], now: number): void {
    for (let i = slots.length - 1; i >= 0; i--) {
      if (slots[i].expiresAt <= now) slots.splice(i, 1);
    }
  }

  private makeRoomForSession(now: number): void {
    if (this.sessions.size < this.maxSessions) return;
    // 超限先清全过期 session，再按插入序淘汰最旧。
    for (const [key, slots] of this.sessions) {
      this.dropExpired(slots, now);
      if (slots.length === 0) this.sessions.delete(key);
    }
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
  }
}

const defaultUserDedup = new TdaiUserDedup();

export interface RecordTdaiTurnOptions {
  /** 旁路去重（/mem 命令单请求回合，且 10min 内重跑属正常使用）。 */
  bypassDedup?: boolean;
}

export function extractLatestUserMessage(messages: unknown[]): TdaiMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown>;
    if (msg?.role !== "user") continue;
    // 只取真实 user_query，避免把 harness 上下文写进 L0
    const content = extractUserQueryText(extractContentText(msg.content));
    if (content.trim()) return { role: "user", content };
  }
  return null;
}

export async function recordTdaiTurn(
  client: TdaiClient,
  identity: TdaiIdentity | null,
  userMessage: TdaiMessage | null,
  assistantContent: string | null | undefined,
  opts: RecordTdaiTurnOptions = {},
): Promise<void> {
  if (!identity || !userMessage) return;
  const assistant = assistantContent?.trim() ? assistantContent : null;
  const dedupKey = dedupPartitionKey(identity);
  const hash = hashUserContent(userMessage.content);
  const duplicate = !opts.bypassDedup && defaultUserDedup.has(dedupKey, hash);

  const messages: TdaiMessage[] = [];
  if (!duplicate) messages.push(userMessage);
  if (assistant) messages.push({ role: "assistant", content: assistant });
  // 命中重复且无 assistant：无可写内容，也不刷新滑窗（没有成功的 addConversation）。
  if (messages.length === 0) return;

  await client.addConversation(identity, messages);
  // 写入成功后才登记/刷新，失败时下次重试仍保留 user 消息。
  if (!opts.bypassDedup) defaultUserDedup.markWritten(dedupKey, hash);
}

/** 测试用：清空共享去重状态。 */
export function resetTdaiUserDedupForTest(): void {
  defaultUserDedup.reset();
}

function dedupPartitionKey(identity: TdaiIdentity): string {
  return JSON.stringify([
    identity.teamId,
    identity.userId,
    identity.agentId,
    identity.sessionId,
    identity.taskId ?? "",
  ]);
}

function hashUserContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (!part || typeof part !== "object" || Array.isArray(part)) return "";
      const p = part as Record<string, unknown>;
      if (p.type !== "text" && p.type !== "input_text") return "";
      return typeof p.text === "string" ? p.text : "";
    }).filter(Boolean).join("\n");
  }
  return "";
}
