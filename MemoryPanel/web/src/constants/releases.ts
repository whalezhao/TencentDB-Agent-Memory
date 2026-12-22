/**
 * 版本公告数据（静态，随前端构建发布）。
 *
 * 约定：
 * - 新公告加在数组**最前面**（最新在上）；
 * - `id` 发布后不要改：前端用它在 localStorage 里记录「已读到哪一条」；
 * - `zh` / `en` 都必须填，界面按当前语言选择；
 * - 面向使用者写，不写实现细节。
 */

export interface LocalizedText {
  zh: string;
  en: string;
}

export interface ReleaseNote {
  id: string;
  version: string;
  /** YYYY-MM-DD */
  date: string;
  title: LocalizedText;
  items: LocalizedText[];
}

export const RELEASE_NOTES: ReleaseNote[] = [
  {
    id: '2.0.4.10',
    version: '2.0.4.10',
    date: '2026-12-22',
    title: { zh: 'Wiki 多跳检索优化', en: 'Improved multi-hop Wiki retrieval' },
    items: [
      {
        zh: '优化 Wiki 的关联知识检索：面对需要经过中间页面才能找到答案的问题，会从强相关页面出发做有界 1–2 跳扩展，并结合桥接页面、概念页和实体提及重叠综合排序，减少泛化页面占位。',
        en: 'Improved related-knowledge retrieval in Wiki: for questions whose answer requires an intermediate page, search now expands up to two hops from strongly relevant pages and ranks results using bridge pages, concept pages and shared entity mentions, reducing generic pages in the top results.',
      },
      {
        zh: '常规单跳检索结果保持不变，旧的多跳算法仍可通过参数回退；隔离评测中二跳关系问题命中率与 MRR 明显提升，检索延迟同步下降。',
        en: 'Single-hop search results remain unchanged, and the previous multi-hop algorithm is still available as a fallback; in isolated evaluation, two-hop relation queries showed higher recall and MRR with lower retrieval latency.',
      },
    ],
  },
  {
    id: '2.0.4.9',
    version: '2.0.4.9',
    date: '2026-12-22',
    title: { zh: '非流式对话记忆写入失败不再导致报错', en: 'Non-stream chat no longer fails when memory write times out' },
    items: [
      {
        zh: '修复使用 OpenAI 兼容接口进行非流式对话时，若后台记忆写入超时或失败，客户端会收到 HTTP 500 空响应的问题；现在记忆写入失败只会记录日志，不影响已生成的回答返回。',
        en: 'Fixed an issue where non-streaming chat over OpenAI-compatible endpoints could return an empty HTTP 500 response if the background memory write timed out or failed; the generated reply is now returned normally and the failure is only logged.',
      },
    ],
  },
  {
    id: '2.0.4.8',
    version: '2.0.4.8',
    date: '2026-12-22',
    title: { zh: 'Agent 弹窗支持搜索资产', en: 'Search assets in Agent dialogs' },
    items: [
      {
        zh: '新增和编辑 Agent 时，Wiki、Code Graph、Skill、Chat Memory 四类资产列表各自提供搜索框，可按名称或标识快速筛选。',
        en: 'When creating or editing an Agent, each of the Wiki, Code Graph, Skill and Chat Memory asset lists now has its own search box to filter by name or identifier.',
      },
      {
        zh: '搜索只影响当前展示，已勾选的资产不会丢失，保存时仍按完整勾选结果提交。',
        en: 'Searching only filters what is shown; checked assets are kept and saving still submits the full selection.',
      },
    ],
  },
  {
    id: '2.0.4.7',
    version: '2.0.4.7',
    date: '2026-12-22',
    title: { zh: 'CodeGraph 支持修改显示名称', en: 'Rename CodeGraph cards' },
    items: [
      {
        zh: 'Knowledge 的 Code_Graph 列表卡片、表格行和详情页新增「编辑名称」入口，可给代码图谱起一个更好认的显示名称。',
        en: 'CodeGraph cards, table rows and the detail page in Knowledge now have an "Edit name" action so you can give each code graph a clearer display name.',
      },
      {
        zh: '改名只影响展示名称，不改变仓库地址、分支、索引和同步；需要该知识资产的写权限。',
        en: 'Renaming only changes the display name and does not affect the repository URL, branch, index or sync; write access to the knowledge asset is required.',
      },
    ],
  },
  {
    id: '2.0.4.6',
    version: '2.0.4.6',
    date: '2026-12-21',
    title: { zh: '代码图谱改为增量更新', en: 'Code graph updates are now incremental' },
    items: [
      {
        zh: '服务重启后，代码仓库没有新提交时不再重新编译代码图谱；有新提交时只处理变化的文件，启动和同步更快、占用更少。',
        en: 'After a restart, repositories with no new commits no longer rebuild their code graph; when there are new commits, only changed files are processed, so startup and sync are faster and use less CPU.',
      },
      {
        zh: '需要 HTTPS 访问令牌的私有仓库同样支持增量同步，令牌不再写入仓库配置。',
        en: 'Private HTTPS repositories that need an access token also support incremental sync, and tokens are no longer written into repository configuration.',
      },
    ],
  },
  {
    id: '2.0.4.5',
    version: '2.0.4.5',
    date: '2026-12-21',
    title: { zh: 'Wiki 检索增强功能默认启用', en: 'Wiki retrieval enhancements enabled by default' },
    items: [
      {
        zh: 'Wiki 检索默认启用智能重排与问题关键词扩展，BM25 关键词检索和混合检索都会使用扩展后的关键词，结果更贴合问题意图。',
        en: 'Wiki search now enables intelligent reranking and question keyword expansion by default; both BM25 keyword search and hybrid search use the expanded terms for more relevant results.',
      },
      {
        zh: '新增多跳实体图谱检索，能沿着实体之间的关系找到关联内容。',
        en: 'Multi-hop entity graph retrieval is now available, following relationships between entities to surface related content.',
      },
      {
        zh: '带引用回答保持启用；当证据不足或无法确定时，会明确提示证据不足，而不会猜测作答。',
        en: 'Cited answers remain enabled; when evidence is insufficient or uncertain, it clearly says there is not enough evidence instead of guessing.',
      },
    ],
  },
  {
    id: '2.0.4.4',
    version: '2.0.4.4',
    date: '2026-12-14',
    title: { zh: 'API Key 可编辑名称与过期时间', en: 'Edit API key name and expiry' },
    items: [
      {
        zh: '「全部 API Key」页的每把 Key 支持编辑：可修改名称与过期时间，清空过期时间表示永不过期；已吊销的 Key 不可编辑。',
        en: 'Each key on the "All API Keys" page can now be edited: change its name or expiry date, or clear the date to make it never expire; revoked keys stay read-only.',
      },
    ],
  },
  {
    id: '2.0.4.3',
    version: '2.0.4.3',
    date: '2026-12-14',
    title: { zh: '管理员统一管理 API Key，下拉框支持搜索', en: 'Unified API key management for admins, searchable dropdowns' },
    items: [
      {
        zh: '「组织与权限」新增「全部 API Key」页（仅管理员可见）：按成员查看每把 Key 的前缀、状态、创建与过期时间，可直接为成员代建 Key，或吊销某一把。',
        en: 'A new "All API Keys" page under Organization (admins only): see each member\'s key prefix, status and dates, create a key on their behalf, or revoke one.',
      },
      {
        zh: '吊销不再删除记录：Key 立即失效，但记录以「已吊销」保留，便于追溯和人工恢复；原有的自助 API Key 页行为不变。',
        en: 'Revoking a key no longer deletes its record: it stops being accepted right away, while the record stays as revoked for auditing and manual recovery. The self-service API Key page is unchanged.',
      },
      {
        zh: '新建 Key 的明文只在创建成功时显示一次，请当场复制；代建时有效期可以留空，表示永不过期。',
        en: 'A new key\'s plaintext is shown only once, at creation — copy it right away. Leave the expiry empty to create a key that never expires.',
      },
      {
        zh: '选项较多、来自服务端的下拉框（选择 Agent、团队成员、团队等）支持输入关键字过滤，长列表可用上下方向键选择。',
        en: 'Dropdowns fed by the server (agents, team members, teams, and more) now accept keyword filtering, and long lists can be navigated with the arrow keys.',
      },
    ],
  },
  {
    id: '2.0.4.2',
    version: '2.0.4.2',
    date: '2026-12-11',
    title: { zh: '技能、Code Graph 与记忆支持跨团队公共可见', en: 'Public skills, code graphs and memories across teams' },
    items: [
      {
        zh: '技能、Code Graph、记忆三类资产都可在详情里把可见范围切为「公共」：其他团队可读取、可挂载到自己的 Agent，写入和删除仍只限资产所属团队。',
        en: 'Skills, code graphs and memories can now be set to Public: other teams can read them and mount them to their own agents, while writes and deletes stay with the owning team.',
      },
      {
        zh: '团队资产列表会同时展示本团队的共享资产和其他团队公开的资产，并用标签区分公共与团队可见。',
        en: 'Team asset lists now include both this team\'s shared assets and assets published publicly by other teams, labelled separately.',
      },
      {
        zh: '挂载公共记忆或公共技能时不需要再加入对方团队，绑定后即可在对话中正常使用。',
        en: 'Mounting a public memory or skill does not require joining the other team; once bound it works in conversations as usual.',
      },
    ],
  },
  {
    id: '2.0.4.1',
    version: '2.0.4.1',
    date: '2026-12-11',
    title: { zh: '版本公告上线，二开能力同步发布', en: 'Release notes, plus this internal release' },
    items: [
      {
        zh: '顶栏新增「更新公告」入口，有未读更新时显示红点；已读状态按账号保存在本机浏览器。',
        en: 'A new "What\'s New" entry in the header, with an unread dot; read state is kept per account in this browser.',
      },
      {
        zh: '知识库支持公共可见性：可跨团队读取与绑定，写入仍限所属团队。',
        en: 'Knowledge bases can be made public: readable and bindable across teams, while writes stay with the owning team.',
      },
      {
        zh: 'Wiki 增加图谱统计与中文分词检索；Code Graph 改为后台线程构建，代码仓地址支持 HTTP 与可选 .git 后缀。',
        en: 'Wiki gains graph stats and Chinese word segmentation; Code Graph builds in a worker thread and accepts HTTP repo URLs with an optional .git suffix.',
      },
      {
        zh: 'MongoDB 存储后端支持 L1 稠密向量召回，并提供历史数据回填脚本。',
        en: 'The MongoDB backend supports L1 dense-vector recall, with a script to backfill existing data.',
      },
      {
        zh: '转发代理支持单请求指定上游地址与 API Key，可在面板按请求覆盖默认上游。',
        en: 'The forwarding proxy accepts a per-request upstream URL and API key, overridable from the panel.',
      },
    ],
  },
  {
    id: '2.0.4',
    version: '2.0.4',
    date: '2026-11-18',
    title: { zh: '记忆整理与导入体验优化', en: 'Better memory consolidation and imports' },
    items: [
      {
        zh: '技能支持一次选择或拖入多个压缩包导入，单个失败不影响其余。',
        en: 'Import several skill archives at once; one failure no longer blocks the rest.',
      },
      {
        zh: '自定义 L1 / L2 / L3 提示词可以选择替换内置段落，而不只是追加。',
        en: 'Custom L1/L2/L3 prompts can now replace the built-in sections, not just append to them.',
      },
      {
        zh: '场景整理分批完成，中断后从上次位置继续；单个场景文件默认不超过 256KB。',
        en: 'Scenario consolidation runs in batches and resumes after interruption; each file stays under 256KB by default.',
      },
      {
        zh: '上游长时间不发数据时不再被提前断开，默认等待 30 分钟。',
        en: 'Idle upstream connections are no longer cut early; the default wait is now 30 minutes.',
      },
      {
        zh: '新增在线会话记录（session trace），便于排查一次请求的完整链路。',
        en: 'Added session trace for inspecting the full path of a request.',
      },
    ],
  },
];

/** 按当前界面语言取文案（非中文一律回落英文）。 */
export function localized(text: LocalizedText, language: string): string {
  return language.startsWith('zh') ? text.zh : text.en;
}