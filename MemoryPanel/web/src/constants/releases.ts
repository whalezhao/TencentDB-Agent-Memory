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