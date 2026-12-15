#!/usr/bin/env npx tsx
/**
 * seed-v2 —— 通过 v2 API 把历史对话灌入 memory-tencentdb gateway。
 *
 * 输入格式与 `npm run seed` 一致（Format A / Format B）：
 *   Format A: { "sessions": [ { sessionKey, sessionId?, conversations: [[msg, ...], ...] } ] }
 *   Format B: [ { sessionKey, sessionId?, conversations: [[msg, ...], ...] } ]
 * 每条消息：{ "role": "user" | "assistant", "content": "...", "timestamp"?: ISO 或 epoch ms }
 *
 * 消息按批写入 POST /v2/conversation/add（单请求最多 100 条），全部写完后轮询
 * POST /v2/pipeline/status 等待 L1 队列排空，确保脚本退出前异步抽取已跑完。
 *
 * @example
 *   npm run seed-v2 -- --input ./scripts/seed-v2/fixtures/minimal.json
 *   node ./bin/seed-v2.mjs --input fixture.json --endpoint http://127.0.0.1:18420
 */

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

/** v2 conversationAddRequestSchema: messages 数组上限 100。 */
const MAX_MESSAGES_PER_REQUEST = 100;
/** v2 conversationItemSchema: content 上限 8192 字符。 */
const MAX_CONTENT_CHARS = 8192;
/** 自动补齐时间戳时的递增量，保证全局单调递增。 */
const TIMESTAMP_STEP_MS = 100;

type Role = "user" | "assistant";

interface SeedMessage {
  role: Role;
  content: string;
  /** ISO 8601。输入无时间戳时按导入顺序自动补齐。 */
  timestamp: string;
}

interface SeedSession {
  sessionId: string;
  messages: SeedMessage[];
}

interface CliOptions {
  input: string;
  endpoint: string;
  serviceId: string;
  teamId: string;
  agentId: string;
  userId: string;
  apiKey: string;
  sessionKeyFallback?: string;
  pollMs: number;
  maxWaitMs: number;
  timeoutMs: number;
  dryRun: boolean;
  wait: boolean;
}

interface ApiEnvelope<T> {
  code: number;
  message?: string;
  request_id?: string;
  data?: T;
}

interface PipelineStatusData {
  l1: { idle: boolean; queued: number; running: number };
}

function usage(): string {
  return `
通过 v2 API 把历史对话灌入 memory-tencentdb gateway。

用法：
  npm run seed-v2 -- --input <file> [选项]

必填：
  --input <path>         输入文件（JSON，Format A / Format B，见文件头注释）

Gateway：
  --endpoint <url>       Gateway 地址；默认 MEMORY_CORE_URL 或 http://127.0.0.1:8420
  --service-id <id>      x-tdai-service-id；默认 MEMORY_CORE_SERVICE_ID 或 default
  --team-id <id>         目标 team；默认 MEMORY_CORE_TEAM_ID 或 default
  --agent-id <id>        目标 agent；默认 MEMORY_CORE_AGENT_ID 或 default
  --user-id <id>         目标 user；默认 MEMORY_CORE_USER_ID 或 default
  --session-key <key>    session 未提供 sessionKey/sessionId 时的兜底 key；默认 seed-user

执行控制：
  --dry-run              只校验输入并打印写入计划，不发请求
  --no-wait              写完不等待 L1 空闲
  --poll-ms <n>          Pipeline 轮询间隔，默认 1000
  --max-wait-ms <n>      等待 L1 空闲上限，默认 600000
  --timeout-ms <n>       单次 HTTP 请求超时，默认 30000
  -h, --help             显示帮助

API Key 只从环境变量读取：
  MEMORY_CORE_API_KEY    Bearer token；未设置时用 local（适用于未开启鉴权的本地 gateway）

示例：
  MEMORY_CORE_API_KEY=*** npm run seed-v2 -- \\
    --input ./scripts/seed-v2/fixtures/minimal.json \\
    --endpoint http://127.0.0.1:8420
`.trim();
}

function parsePositiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} 需要正整数，收到: ${value}`);
  }
  return parsed;
}

function parseCli(argv: string[]): CliOptions {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      input: { type: "string" },
      endpoint: { type: "string" },
      "service-id": { type: "string" },
      "team-id": { type: "string" },
      "agent-id": { type: "string" },
      "user-id": { type: "string" },
      "session-key": { type: "string" },
      "poll-ms": { type: "string" },
      "max-wait-ms": { type: "string" },
      "timeout-ms": { type: "string" },
      "dry-run": { type: "boolean" },
      "no-wait": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    console.log(usage());
    process.exit(0);
  }

  const input = values.input;
  if (!input) throw new Error(`缺少 --input <path>\n\n${usage()}`);

  return {
    input: path.resolve(process.cwd(), input),
    endpoint: (values.endpoint ?? process.env.MEMORY_CORE_URL ?? "http://127.0.0.1:8420").replace(/\/+$/, ""),
    serviceId: values["service-id"] ?? process.env.MEMORY_CORE_SERVICE_ID ?? "default",
    teamId: values["team-id"] ?? process.env.MEMORY_CORE_TEAM_ID ?? "default",
    agentId: values["agent-id"] ?? process.env.MEMORY_CORE_AGENT_ID ?? "default",
    userId: values["user-id"] ?? process.env.MEMORY_CORE_USER_ID ?? "default",
    apiKey: process.env.MEMORY_CORE_API_KEY ?? "local",
    sessionKeyFallback: values["session-key"],
    pollMs: parsePositiveInt(values["poll-ms"], 1000, "--poll-ms"),
    maxWaitMs: parsePositiveInt(values["max-wait-ms"], 600_000, "--max-wait-ms"),
    timeoutMs: parsePositiveInt(values["timeout-ms"], 30_000, "--timeout-ms"),
    dryRun: values["dry-run"] === true,
    wait: values["no-wait"] !== true,
  };
}

// ─────────────────────────────────────────────
// 输入加载与校验
// ─────────────────────────────────────────────

function inputError(message: string): Error {
  return new Error(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTimestamp(value: unknown, where: string): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw inputError(`${where}: timestamp 不是有效数字`);
    return new Date(value).toISOString();
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) throw inputError(`${where}: timestamp 无法解析为时间: ${value}`);
    return new Date(ms).toISOString();
  }
  throw inputError(`${where}: timestamp 只支持 ISO 字符串或 epoch 毫秒`);
}

interface ParsedMessage {
  role: Role;
  content: string;
  timestamp?: string;
}

function parseMessage(raw: unknown, where: string): ParsedMessage {
  if (!isRecord(raw)) throw inputError(`${where}: 消息必须是对象`);
  const { role, content, timestamp } = raw;
  if (role !== "user" && role !== "assistant") {
    throw inputError(`${where}: role 只支持 user / assistant（v2 API 限制），收到: ${String(role)}`);
  }
  if (typeof content !== "string" || content.length === 0) {
    throw inputError(`${where}: content 必须是非空字符串`);
  }
  if (content.length > MAX_CONTENT_CHARS) {
    throw inputError(`${where}: content 长度 ${content.length} 超过 v2 API 上限 ${MAX_CONTENT_CHARS}`);
  }
  return {
    role,
    content,
    timestamp: timestamp == null ? undefined : parseTimestamp(timestamp, where),
  };
}

/**
 * 解析输入文件，返回按 session 分组的消息（保持原始顺序）。
 *
 * 时间戳规则与 `seed` 命令一致：全部缺失 → 按导入顺序自动补齐；部分缺失 →
 * 报错，避免同一份数据里混入两种时间语义。
 */
function loadInput(filePath: string, sessionKeyFallback?: string): SeedSession[] {
  if (!fs.existsSync(filePath)) throw inputError(`输入文件不存在: ${filePath}`);
  const text = fs.readFileSync(filePath, "utf-8").trim();
  if (!text) throw inputError(`输入文件为空: ${filePath}`);

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw inputError(`JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  let rawSessions: unknown[];
  if (isRecord(raw) && Array.isArray(raw.sessions)) {
    rawSessions = raw.sessions;
  } else if (Array.isArray(raw)) {
    rawSessions = raw;
  } else {
    throw inputError('无法识别的输入格式：期望 { "sessions": [...] } 或 [ { sessionKey, conversations }, ... ]');
  }

  const sessions: SeedSession[] = [];
  const pending: Array<{ sessionId: string; messages: ParsedMessage[] }> = [];
  let withTs = 0;
  let withoutTs = 0;

  rawSessions.forEach((rawSession, si) => {
    const where = `sessions[${si}]`;
    if (!isRecord(rawSession)) throw inputError(`${where}: session 必须是对象`);

    const sessionKey = typeof rawSession.sessionKey === "string" ? rawSession.sessionKey.trim() : "";
    const explicitId = typeof rawSession.sessionId === "string" ? rawSession.sessionId.trim() : "";
    const sessionId = explicitId || sessionKey || sessionKeyFallback || "seed-user";

    const rounds = rawSession.conversations;
    if (!Array.isArray(rounds)) throw inputError(`${where}: conversations 必须是轮次数组`);

    const messages: ParsedMessage[] = [];
    rounds.forEach((rawRound, ri) => {
      const roundWhere = `${where}.conversations[${ri}]`;
      if (!Array.isArray(rawRound)) throw inputError(`${roundWhere}: 每轮必须是消息数组`);
      rawRound.forEach((rawMessage, mi) => {
        const parsed = parseMessage(rawMessage, `${roundWhere}[${mi}]`);
        if (parsed.timestamp === undefined) withoutTs++;
        else withTs++;
        messages.push(parsed);
      });
    });

    if (messages.length === 0) throw inputError(`${where}: 没有可导入的消息`);
    pending.push({ sessionId, messages });
  });

  if (withTs > 0 && withoutTs > 0) {
    throw inputError(`时间戳必须全部提供或全部省略，当前 ${withTs} 条有、${withoutTs} 条没有`);
  }

  let filledTs = Date.now();
  for (const { sessionId, messages } of pending) {
    sessions.push({
      sessionId,
      messages: messages.map((message) => ({
        role: message.role,
        content: message.content,
        timestamp: message.timestamp ?? new Date((filledTs += TIMESTAMP_STEP_MS)).toISOString(),
      })),
    });
  }

  return sessions;
}

// ─────────────────────────────────────────────
// Gateway 客户端
// ─────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class GatewayClient {
  constructor(private readonly opts: CliOptions) {}

  private async post<T>(pathName: string, body: unknown): Promise<ApiEnvelope<T>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
    try {
      const response = await fetch(`${this.opts.endpoint}${pathName}`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.opts.apiKey}`,
          "x-tdai-service-id": this.opts.serviceId,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      let parsed: ApiEnvelope<T>;
      try {
        parsed = JSON.parse(text) as ApiEnvelope<T>;
      } catch {
        throw new Error(`${pathName} 返回非 JSON（HTTP ${response.status}）: ${text.slice(0, 200)}`);
      }
      if (!response.ok || parsed.code !== 0) {
        throw new Error(
          `${pathName} 失败: HTTP ${response.status} code=${parsed.code} message=${parsed.message ?? "-"} request_id=${parsed.request_id ?? "-"}`,
        );
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  async addConversation(sessionId: string, messages: SeedMessage[]): Promise<number> {
    const response = await this.post<{ accepted_ids?: string[]; total_count?: number }>("/v2/conversation/add", {
      team_id: this.opts.teamId,
      agent_id: this.opts.agentId,
      user_id: this.opts.userId,
      session_id: sessionId,
      messages: messages.map((message) => ({
        role: message.role,
        content: message.content,
        timestamp: message.timestamp,
        // 历史导入：recorded_at 与消息发生时间一致，L0 才会按原始时间排序，
        // 而不是按导入时刻。
        recorded_at: message.timestamp,
      })),
    });
    const accepted = response.data?.accepted_ids?.length ?? response.data?.total_count;
    if (typeof accepted !== "number") {
      throw new Error("/v2/conversation/add 响应缺少 accepted_ids / total_count");
    }
    return accepted;
  }

  async pipelineStatus(): Promise<PipelineStatusData> {
    const response = await this.post<PipelineStatusData>("/v2/pipeline/status", {});
    if (!response.data) throw new Error("/v2/pipeline/status 响应缺少 data");
    return response.data;
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}

async function waitForL1Idle(client: GatewayClient, pollMs: number, maxWaitMs: number): Promise<void> {
  const startedAt = Date.now();
  let lastLogAt = 0;
  while (Date.now() - startedAt <= maxWaitMs) {
    const status = await client.pipelineStatus();
    if (status.l1.idle) {
      console.log("[pipeline] L1 已空闲");
      return;
    }
    if (Date.now() - lastLogAt >= 5_000) {
      console.log(`[pipeline] L1 queued=${status.l1.queued} running=${status.l1.running}`);
      lastLogAt = Date.now();
    }
    await sleep(pollMs);
  }
  console.warn(`[pipeline] 等待 L1 空闲超过 ${maxWaitMs}ms；数据已写入 L0，后台会继续处理`);
}

// ─────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────

async function main(): Promise<void> {
  const opts = parseCli(process.argv.slice(2));
  const sessions = loadInput(opts.input, opts.sessionKeyFallback);
  const totalMessages = sessions.reduce((sum, session) => sum + session.messages.length, 0);

  console.log(`[config] endpoint=${opts.endpoint} service=${opts.serviceId} team=${opts.teamId} agent=${opts.agentId} user=${opts.userId}`);
  console.log(`[input] sessions=${sessions.length} messages=${totalMessages} file=${opts.input}`);

  if (opts.dryRun) {
    for (const session of sessions) {
      const batches = chunk(session.messages, MAX_MESSAGES_PER_REQUEST);
      console.log(`[dry-run] session=${session.sessionId} messages=${session.messages.length} batches=${batches.length}`);
    }
    console.log("[dry-run] 未写入任何数据");
    return;
  }

  const client = new GatewayClient(opts);
  let imported = 0;

  for (const session of sessions) {
    const batches = chunk(session.messages, MAX_MESSAGES_PER_REQUEST);
    for (const [index, batch] of batches.entries()) {
      const accepted = await client.addConversation(session.sessionId, batch);
      if (accepted !== batch.length) {
        throw new Error(
          `接收数量不一致: session=${session.sessionId} batch=${index + 1}/${batches.length} expected=${batch.length} accepted=${accepted}`,
        );
      }
      imported += accepted;
      console.log(
        `[seed] session=${session.sessionId} batch=${index + 1}/${batches.length} accepted=${accepted}`,
      );
    }
  }

  if (opts.wait) {
    await waitForL1Idle(client, opts.pollMs, opts.maxWaitMs);
  }

  console.log(`[seed] done sessions=${sessions.length} messages=${imported}`);
}

main().catch((err: unknown) => {
  console.error(`[seed-v2] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
