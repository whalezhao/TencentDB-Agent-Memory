#!/usr/bin/env bash
# 单独拉起 proxy（context-proxy，端口 8096）。
#
# proxy 的转发上游走 PROXY_UPSTREAM_URL（与 memory 组的 MEMORY_LLM_* 独立）。
# proxy 会调 memory:8420 做鉴权 / skill / tdai memory 注入；调 memory-hub:8125
# 做 sessionInit control plane。可以单跑 proxy 但相关能力会降级 / 关闭。
#
# 用法：
#   ./start-proxy.sh
#
# 需要以下 proxy 组参数（写在 .env）：
#   PROXY_UPSTREAM_URL / PROXY_UPSTREAM_API_KEY / PROXY_UPSTREAM_MODEL

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_lib.sh
source "$SCRIPT_DIR/_lib.sh"

load_env
require_vars \
  PROXY_IMAGE PROXY_PORT \
  PROXY_UPSTREAM_URL PROXY_UPSTREAM_API_KEY PROXY_UPSTREAM_MODEL
check_analytics_clickhouse

# 与 memory-core 保持一致的 gateway 内部凭据（默认 local，仅本地体验）
MEMORY_CORE_GATEWAY_API_KEY="${MEMORY_CORE_GATEWAY_API_KEY:-local}"

CONTAINER=tdai-proxy
NETWORK=tdai-memory-stack

if ! $DOCKER network inspect "$NETWORK" >/dev/null 2>&1; then
  info "创建 docker 网络 $NETWORK"
  $DOCKER network create "$NETWORK" >/dev/null
fi

# 依赖检查（不阻塞，仅提醒）
if ! $DOCKER ps --format '{{.Names}}' 2>/dev/null | grep -qx "tdai-memory-core"; then
  warn "memory-core 容器未运行，proxy 的 auth / tdai memory / skill 注入将全部降级。"
fi
if ! $DOCKER ps --format '{{.Names}}' 2>/dev/null | grep -qx "tdai-memory-hub"; then
  warn "memory-hub 容器未运行，proxy 的 sessionInit control plane 不可达。"
fi

pull_image "$PROXY_IMAGE"
rm_container_if_exists "$CONTAINER"

# proxy 只从 YAML 读上游 URL / API key（不认 PROXY_UPSTREAM_URL 环境变量），
# 所以我们从 .env 生成一个最小 config.yaml 挂到容器 /data/config.yaml。
# 容器 CMD 已经是 [--config /data/config.yaml]。
CONFIG_DIR="${PROXY_CONFIG_DIR:-$SCRIPT_DIR/.proxy-config}"
mkdir -p "$CONFIG_DIR"
CONFIG_FILE="$CONFIG_DIR/config.yaml"

# ── 三大能力开关（默认最小可用；打开时自动串联依赖）──
# PROXY_ENABLE_AUTH        : 客户端凭 x-tdai-user-key 走内核 auth/verify → user_id
# PROXY_ENABLE_SESSION_INIT: 首轮弹表单选 team/agent/task；依赖 auth+tdai
# PROXY_ENABLE_TDAI        : L2/L3 记忆注入 + L1 召回；依赖 memory-core
#
# 便捷开关 PROXY_FULL_STACK=1 一键把三个都开。
if [[ "${PROXY_FULL_STACK:-0}" == "1" ]]; then
  PROXY_ENABLE_AUTH=1
  PROXY_ENABLE_TDAI=1
  PROXY_ENABLE_SESSION_INIT=1
fi
PROXY_ENABLE_AUTH="${PROXY_ENABLE_AUTH:-0}"
PROXY_ENABLE_TDAI="${PROXY_ENABLE_TDAI:-0}"
PROXY_ENABLE_SESSION_INIT="${PROXY_ENABLE_SESSION_INIT:-0}"

# sessionInit 依赖 auth 拿 user_id；开 sessionInit 时自动补 auth
if [[ "$PROXY_ENABLE_SESSION_INIT" == "1" && "$PROXY_ENABLE_AUTH" != "1" ]]; then
  warn "PROXY_ENABLE_SESSION_INIT=1 需要 auth；自动打开 PROXY_ENABLE_AUTH"
  PROXY_ENABLE_AUTH=1
fi

bool() { [[ "$1" == "1" ]] && echo "true" || echo "false"; }

# ── 可选增强段（全部由 .env 驱动）──
# 这几段以前只能手改 config.yaml，重跑本脚本就被清空，症状很隐蔽：
# injection.externalGatewayUrl 缺失 → proxy 把容器网卡 IP（172.18.0.5）写进注入块，
# 其他 docker 网络里的客户端拿到 <skill_tools>/<tdai_memory_tools> 一律超时。
truthy() { [[ "${1:-}" == "1" || "${1:-}" == "true" ]] && echo true || echo false; }
if [[ -n "${MEMORY_HUB_PROXY_PUBLIC_URL:-}" ]]; then
  INJECTION_GATEWAY_LINE="  externalGatewayUrl: \"${MEMORY_HUB_PROXY_PUBLIC_URL}\""
else
  INJECTION_GATEWAY_LINE=""
  warn "MEMORY_HUB_PROXY_PUBLIC_URL 未设置：注入块将使用容器网卡 IP，跨网络客户端会超时"
fi
EXTRA_SECTIONS=""
if [[ "${PROXY_REDIS_ENABLED:-0}" == "1" ]]; then
  EXTRA_SECTIONS+="redis:
  enabled: true
  host: \"${PROXY_REDIS_HOST:-redis}\"
  port: ${PROXY_REDIS_PORT:-6379}
  password: \"${PROXY_REDIS_PASSWORD:-}\"
  db: ${PROXY_REDIS_DB:-0}
  ttlSeconds: ${PROXY_REDIS_TTL_SECONDS:-1800}
"
else
  EXTRA_SECTIONS+="redis:
  enabled: false
"
fi
if [[ "${PROXY_SKILL_SELECTION:-0}" == "1" && -n "${PROXY_JEV_ENDPOINT:-}" ]]; then
  EXTRA_SECTIONS+="selection:
  strategies:
    jev:
      provider: jev
      endpoint: \"${PROXY_JEV_ENDPOINT}\"
      apiKey: \"${PROXY_JEV_API_KEY:-${TYPESAFE_API_KEY:-}}\"
      model: \"${PROXY_JEV_MODEL:-}\"
      timeoutMs: ${PROXY_JEV_TIMEOUT_MS:-${MEMORY_CORE_JEV_TIMEOUT_MS:-15000}}
      minConfidence: 0
skillRuntime:
  selection:
    enabled: true
    strategy: jev
    maxCandidates: ${PROXY_SKILL_MAX_CANDIDATES:-20}
    contextCharBudget: ${PROXY_SKILL_CONTEXT_CHARS:-6000}
    contentCharBudget: ${PROXY_SKILL_CONTENT_CHARS:-24000}
    useConversationQuery: true
"
fi
# ANALYTICS_CLICKHOUSE_ENABLED=true 时由文末 ANALYTICS_CLICKHOUSE_* 块输出 clickhouse，
# 这里不再输出 PROXY_*/KNOWLEDGE_* 回退块，否则会出现两个顶层 clickhouse:（js-yaml 报 duplicated mapping key）。
if [[ "${ANALYTICS_CLICKHOUSE_ENABLED:-false}" != "true" \
  && "$(truthy "${PROXY_CLICKHOUSE_ENABLED:-${KNOWLEDGE_CLICKHOUSE_ENABLED:-false}}")" == "true" ]]; then
  EXTRA_SECTIONS+="clickhouse:
  enabled: true
  url: \"${PROXY_CLICKHOUSE_URL:-${KNOWLEDGE_CLICKHOUSE_URL:-http://tdai-clickhouse:8123}}\"
  database: \"${PROXY_CLICKHOUSE_DATABASE:-${KNOWLEDGE_CLICKHOUSE_DATABASE:-context_proxy}}\"
  user: \"${PROXY_CLICKHOUSE_USER:-${KNOWLEDGE_CLICKHOUSE_USER:-default}}\"
  password: \"${PROXY_CLICKHOUSE_PASSWORD:-${KNOWLEDGE_CLICKHOUSE_PASSWORD:-}}\"
"
fi

info "生成 proxy config → $CONFIG_FILE  (auth=$(bool $PROXY_ENABLE_AUTH) session-init=$(bool $PROXY_ENABLE_SESSION_INIT) tdai=$(bool $PROXY_ENABLE_TDAI))"
cat > "$CONFIG_FILE" <<YAML
# 由 start-proxy.sh 自动生成 —— 每次启动覆盖，请不要手动改。
server:
  host: 0.0.0.0
  port: 8096
  forwardTimeoutMs: 600000

upstream:
  url: "${PROXY_UPSTREAM_URL}"
  apiKey: "${PROXY_UPSTREAM_API_KEY}"

log:
  file: ""
  level: info
  backend: console

# tdai 内核对接（用于 injection / skill / auth 拉取）
tdai:
  enabled: $(bool $PROXY_ENABLE_TDAI)
  endpoint: "http://memory-core:8420"
  apiKey: "${MEMORY_CORE_GATEWAY_API_KEY}"
  serviceId: default
  memory:
    enabled: true
    inject: true
    writeL0: true
    recallL1: true
    injectL2L3: true

skill:
  endpoint: "http://memory-core:8420"
  serviceToken: "${MEMORY_CORE_GATEWAY_API_KEY}"

# knowledge 注入器的注册门槛（shouldRegisterKnowledgeInjector）：
# injectors 含 knowledge + knowledge.enabled + knowledge.serviceToken 三者同时满足。
# 缺了这一段时注入器静默不注册，<knowledge_tools> 永远不会出现。
knowledge:
  enabled: $(bool $PROXY_ENABLE_TDAI)
  endpoint: "http://memory-core:8420"
  serviceToken: "${MEMORY_CORE_GATEWAY_API_KEY}"
  serviceId: default

auth:
  enabled: $(bool $PROXY_ENABLE_AUTH)
  url: "http://memory-core:8420"
  timeoutMs: 5000

sessionInit:
  enabled: $(bool $PROXY_ENABLE_SESSION_INIT)
  maxRetries: 3
  injectAgentContext: true
  injectTaskContext: true
  headerAutoSelect:
    enabled: true
    teamHeader: "x-team-id"
    agentHeader: "x-agent-id"
    taskHeader: "x-task-id"
    onMismatch: "form"

costGuard:
  enabled: false

# 打开 skill + knowledge + tdai-memory 三个注入器；
# knowledge 依赖 memory-hub 起来，否则 hook 内部会降级为空块。
injection:
  enabled: true
${INJECTION_GATEWAY_LINE}
  injectors:
    - skill
    - knowledge
    - tdai-memory
${EXTRA_SECTIONS}
YAML

if [[ "${ANALYTICS_CLICKHOUSE_ENABLED:-false}" == "true" ]]; then
  # Serialize settings as quoted YAML strings, including passwords with quotes or backslashes.
  yaml_string() {
    local value="$1"
    value=${value//\\/\\\\}
    value=${value//\"/\\\"}
    value=${value//$'\n'/\\n}
    value=${value//$'\r'/\\r}
    value=${value//$'\t'/\\t}
    printf '"%s"' "$value"
  }
  cat >> "$CONFIG_FILE" <<YAML

clickhouse:
  enabled: true
  url: $(yaml_string "$ANALYTICS_CLICKHOUSE_ENDPOINT")
  database: $(yaml_string "${ANALYTICS_CLICKHOUSE_DATABASE:-context_proxy}")
  user: $(yaml_string "${ANALYTICS_CLICKHOUSE_USERNAME:-default}")
  password: $(yaml_string "${ANALYTICS_CLICKHOUSE_PASSWORD:-}")
YAML
fi

info "启动 proxy (image=$PROXY_IMAGE, port=$PROXY_PORT)"
$DOCKER run -d --name "$CONTAINER" \
  --restart unless-stopped \
  --network "$NETWORK" \
  --network-alias proxy \
  --add-host=host.docker.internal:host-gateway \
  -p "${PROXY_PORT}:8096" \
  -v "$CONFIG_FILE:/data/config.yaml:ro" \
  "$PROXY_IMAGE" >/dev/null

wait_healthy "$CONTAINER" 90
ok "proxy 已启动 → http://localhost:${PROXY_PORT}/"
ok "  用法：把 coding agent 的 API base 指向 http://localhost:${PROXY_PORT}"
