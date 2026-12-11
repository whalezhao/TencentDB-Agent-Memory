/**
 * stages/resolve-target-full.ts — 完整 cost-guard target 解析 stage。
 *
 * 提取自 openai-chat + anthropic runner ~35 行 相同的 target 解析块:
 *   1. per-agent effectiveApiKey (agents map 优先, 缺失走 upstream.apiKey)
 *   2. defaultUpstreamUrl (per-agent → protocol-specific fallback → upstream.url)
 *   3. forwardEndpoint (匹配 whitelist / 兜底)
 *   4. costGuardMode (markerOptIn=false → "full"; true → resolveCostGuardMode)
 *   5. resolveForwardTarget → 拿最终 ForwardTarget
 *
 * 与 stages/resolve-target.ts 区别: 老那个是 raw resolveForwardTarget wrapper
 * (只做一件事); 本 stage 是"完整装配"流水线, 包含所有相关的 upstream URL /
 * apiKey / endpoint 计算 (与 runner 内 inline 完全对齐)。
 */

import type { Context } from "hono";
import type { ProxyConfig } from "../../types.js";
import {
  resolveForwardTarget,
  type ForwardTarget,
} from "../../guard-adapter.js";
import { matchWhitelistEndpoint, hasCostGuardMarker, resolveCostGuardMode } from "../../routes/whitelist.js";

export interface ResolveTargetFullInput {
  c: Context;
  config: ProxyConfig;
  protocol: "openai" | "anthropic";
  agentFromPath?: string;
  keyId: string;
  sessionKey: string;
  messages: unknown[];
  hasTools: boolean;
  body: Record<string, unknown>;
  modelId: string;
  headers: Record<string, string>;
  traceId: string;
  startTime: string;
  spaceId: string;
  /** Client's model before applyMainModel pinned it; omitted when nothing was pinned. */
  requestedModel?: string;
  /** The client named the pool service (`applyPoolService(...).routed`). */
  modelPool?: boolean;
}

export interface ResolveTargetFullResult {
  target: ForwardTarget;
  effectiveApiKey: string;
  forwardEndpoint: string;
  costGuardMode: string;
  /** agentUpstreamEntry — 保留供 caller 判断 case (a)/(b)/(c) */
  hasAgentEntry: boolean;
}

/**
 * 客户端自定义上游头（p-url + p-api-key）。
 * 两个头同时存在且 URL 为 http/https 才生效；否则返回 null 走默认上游。
 */
export function resolveHeaderUpstream(
  headers: Record<string, string> | undefined,
): { url: string; apiKey: string } | null {
  const url = (headers?.["p-url"] ?? "").trim();
  const apiKey = (headers?.["p-api-key"] ?? "").trim();
  if (!url || !apiKey) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  } catch {
    return null;
  }
  return { url, apiKey };
}

/** 头上游覆盖是否生效（runner 里用于压过 instance-upstream 行）。 */
export function hasHeaderUpstreamOverride(headers: Record<string, string> | undefined): boolean {
  return resolveHeaderUpstream(headers) !== null;
}

export async function stageResolveTargetFull(
  input: ResolveTargetFullInput,
): Promise<ResolveTargetFullResult> {
  const { c, config, protocol, agentFromPath } = input;

  const agentUpstreamEntry = agentFromPath ? config.upstream.agents?.[agentFromPath] : undefined;
  // ── 客户端自定义上游（p-url + p-api-key 同时存在才生效）──
  // 整体替换默认上游 base 与鉴权 key，优先级高于 agents 表 / costGuard / 全局配置；
  // 任一头缺失或 URL 非法 → 视为未携带，完全走原逻辑。
  const headerUpstream = resolveHeaderUpstream(input.headers);
  const effectiveApiKey = headerUpstream
    ? headerUpstream.apiKey
    : agentUpstreamEntry
      ? (agentUpstreamEntry.apiKey ?? "")
      : config.upstream.apiKey;

  // defaultUpstreamUrl: openai 走 upstream.url; anthropic 有额外 anthropicUpstream fallback
  const defaultUpstreamUrl = headerUpstream?.url
    ?? (protocol === "anthropic"
      ? (agentUpstreamEntry?.url || config.costGuard.anthropicUpstream?.url || config.upstream.url)
      : (agentUpstreamEntry?.url ?? config.upstream.url));

  // Whitelist endpoint: openai=/chat/completions, anthropic=/messages
  const forwardEndpoint = matchWhitelistEndpoint(c.req.path)?.upstreamEndpoint
    ?? (protocol === "anthropic" ? "/messages" : "/chat/completions");

  const costGuardMode = config.costGuard.markerOptIn ? resolveCostGuardMode(c.req.path) : "full";
  const target: ForwardTarget = await resolveForwardTarget(config, {
    keyId: `${input.keyId}:${input.sessionKey}`,
    messages: input.messages,
    protocol,
    hasTools: input.hasTools,
    body: input.body,
    modelId: input.modelId,
    defaultUpstreamUrl,
    requestPath: forwardEndpoint,
    headers: input.headers,
    traceId: input.traceId,
    startTime: input.startTime,
    spaceId: input.spaceId,
    ...(input.requestedModel !== undefined ? { requestedModel: input.requestedModel } : {}),
    ...(input.modelPool ? { modelPool: true } : {}),
    // markerOptIn=false (default/prod): 每个请求都走 router (`/cost-guard` 路径 404)
    // markerOptIn=true (test): 只有带 marker 才启用 router; 裸路径 passthrough
    useGuard: config.costGuard.markerOptIn ? hasCostGuardMarker(c.req.path) : true,
    agentName: agentFromPath,
    costGuardMode,
  });

  return {
    target,
    effectiveApiKey,
    forwardEndpoint,
    costGuardMode,
    hasAgentEntry: !!agentUpstreamEntry,
  };
}
