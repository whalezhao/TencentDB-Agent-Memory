# session-init 的 agent 列表原本按 owner 过滤（listAgents(team_id, userId)），
# 用户在 Vega 里选了别人创建的专家时，该专家不在"我 owner 的"列表里 →
# resolvePresetIdentity 判 mismatch → header 自动预选失效 → 回退交互表单
# （AskUserQuestion）。claude -p 没有该工具，这一轮直接报错作废。
# 本补丁改为团队全量（listAgents(team_id)），与 Vega 下拉（hub 团队全量）口径一致。
FROM agentmemory/memory-proxy:2.0.4-up20261120
USER root
RUN set -e; F=/app/src/session/claude-code/init.ts; sed -i "s|metadataClient.listAgents(t.team_id, userId),|metadataClient.listAgents(t.team_id),|" "$F"; grep -q "listAgents(t.team_id),$" "$F"; ! grep -q "listAgents(t.team_id, userId)" "$F"
USER app
