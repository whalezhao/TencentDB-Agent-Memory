# 二开开发分支说明

本仓库的二开（internal）代码统一维护在 `internal/develop`，部署与新增功能都以它为准。

## 分支模型

| 分支 | 用途 | 推送目标 |
|---|---|---|
| `internal/develop` | 二开集成分支：所有内部功能 + 部署补丁 | `fork`（whalezhao） |
| `origin/feat/server_team` | 官方上游，只读，不直接提交 | 不推送 |
| `feat/*` | 单个功能，从 `internal/develop` 拉出，完成后合回 | 可选推送 |

本地 remote 约定：

```bash
git remote add origin https://github.com/TencentCloud/TencentDB-Agent-Memory.git
git remote add fork   https://github.com/whalezhao/TencentDB-Agent-Memory.git
git fetch origin
git switch -c internal/develop --track fork/internal/develop
```

## 当前包含的二开内容

- `feat(knowledge)`：公共（public）知识库可见性，跨团队可读/可绑定，写仍限所属团队。
- `feat(mongo)`：Mongo 后端 L1 稠密向量召回 + 回填脚本 `MemoryCore/scripts/backfill-l1-vectors.mjs`。
- `feat(proxy)`：`p-url` / `p-api-key` 单请求上游直连（含面板引导页文档）。
- `feat(knowledge)`：wiki 图谱统计与 jieba 分词；code-graph worker 线程构建；HTTP git 地址；`.git` 后缀可选。
- `chore(deploy)`：自建部署补丁（镜像源、ClickHouse/代码来源 env、restart 策略、admin key、LLM proxy 绑定）。

## 日常开发

```bash
git switch internal/develop
git pull --ff-only                 # 从 fork 拉最新二开代码
git switch -c feat/my-change
# ... 开发、提交 ...
git switch internal/develop
git merge --no-ff feat/my-change
git push
```

## 合并官方新版本

只在需要时手动合并，不做自动跟踪：

```bash
git fetch origin
git switch internal/develop
git merge origin/feat/server_team   # 用 merge，不要 rebase
# 解决冲突 → 跑验证 → 提交 merge
git push
```

验证清单（按改动范围取舍）：

```bash
(cd MemoryCore && npx vitest run src/metadata/router/public-visibility.test.ts && npm run build:plugin)
(cd MemoryPanel && npm run typecheck)
(cd MemoryPanel/web && npx tsc --noEmit && npx vite build)
(cd MemoryKnowledge && npx tsc --noEmit)
bash -n deploy/global-images/start-memory-hub.sh
```

说明：`MemoryProxy` 的 `@context-proxy/cost-guard` 是构建期注入的可选包，本地 typecheck 报缺包属正常现象，以 Docker 构建结果为准。

## 版本号规则

二开版本 = 官方版本 + 内部序号，不占用官方下一个版本号：

| 官方基线 | 我们的第 1 次发布 | 第 2 次 | 第 3 次 |
|---|---|---|---|
| `2.0.4` | `2.0.4.1` | `2.0.4.2` | `2.0.4.3` |
| `2.0.5`（官方升级后） | `2.0.5.1` | `2.0.5.2` | … |

不要写成 `2.0.5` 这种直接接官方号的形式。公告的 `id` / `version`、镜像 tag
（`agentmemory/memory-hub:2.0.4.1-int20261211`）都按这个规则。

## 版本公告（前端）

面板顶栏「更新公告」读取 `MemoryPanel/web/src/constants/releases.ts` 里的静态数组，
随前端构建发布；未读状态按用户存在浏览器 localStorage。

新增一条公告：

1. 在 `RELEASE_NOTES` **数组最前面**插入一条，`id` 用版本号（发布后不要改）。
2. `zh` / `en` 都填，面向使用者写（做了什么、对他们有什么影响），不写实现细节。
3. 本地验证：`(cd MemoryPanel/web && npx tsc --noEmit)`。

## 部署 246

口令「部署 246」的完整流程（Claude Code 执行）：

1. 用上次公告以来的提交整理一条公告，写入 `MemoryPanel/web/src/constants/releases.ts`
   （版本号按上一节规则递增，见「版本公告」）。
2. 前端验证：`(cd MemoryPanel/web && npx tsc --noEmit && npx vite build)`。
3. 提交并推送：`git push fork internal/develop`。
4. 在 246 的仓库目录快进到最新（前提是已把服务器上的本地改动纳入 `internal/develop`）：

```bash
cd /home/ai/apps/TencentDB-Agent-Memory
git remote add fork https://github.com/whalezhao/TencentDB-Agent-Memory.git 2>/dev/null || true
git fetch fork internal/develop
git merge --ff-only fork/internal/develop
```

5. 构建 hub 镜像（只改前端时只重建 hub）：

```bash
cd deploy/panel-knowledge-combined
IMAGE_NAME=agentmemory/memory-hub IMAGE_TAG=2.0.4.1-int$(date +%Y%m%d) ./build.sh
```

6. 把 `deploy/global-images/.env` 的 `MEMORY_HUB_IMAGE` 改成上一步的 tag，重启：

```bash
cd deploy/global-images
./start-memory-hub.sh     # core / proxy 没改就不要重启它们
```

7. 验证：容器 healthy，且新公告文案确实进了线上 bundle：
   `docker exec tdai-memory-hub grep -l '<新公告标题>' /app/panel/web/dist/assets/*.js`。

## 给官方提 PR

不要从 `internal/develop` 直接提。从上游拉临时分支，只 cherry-pick 通用改动：

```bash
git fetch origin
git switch -c upstream/my-feature origin/feat/server_team
git cherry-pick <commit>
git push fork upstream/my-feature
```