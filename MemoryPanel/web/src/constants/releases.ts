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
    id: '2.0.5',
    version: '2.0.5',
    date: '2026-12-11',
    title: { zh: '面板新增版本公告', en: 'Release notes in the panel' },
    items: [
      {
        zh: '顶栏新增「更新公告」入口，有未读更新时显示红点。',
        en: 'A new "What\'s New" entry in the header, with a dot when updates are unread.',
      },
      {
        zh: '每次发布的功能与改进会整理成公告，点开即可回看历史版本。',
        en: 'Each release is summarized there, and you can browse previous ones.',
      },
      {
        zh: '已读状态按账号保存在本机浏览器，换账号互不影响。',
        en: 'Read state is stored per account in this browser; switching accounts does not carry over.',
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