/**
 * 版本公告的已读状态。
 *
 * 已读标记按用户隔离存在 localStorage，值是「最后一条已读公告的 id」。
 * 公告数组约定最新在前（见 @/constants/releases）。
 */
import type { ReleaseNote } from '@/constants/releases';

const SEEN_KEY_PREFIX = 'memoryhub.releaseNotes.seen';

export function seenKeyOf(userId?: string): string {
  return `${SEEN_KEY_PREFIX}.${userId ?? 'anonymous'}`;
}

export function readSeenId(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null; // 隐私模式 / 禁用存储时按「未读」处理
  }
}

export function writeSeenId(key: string, releaseId: string): void {
  try {
    window.localStorage.setItem(key, releaseId);
  } catch {
    // 存不进去只影响下次红点，不影响公告本身
  }
}

/**
 * 未读公告数量：顶栏红点与提示文案都用它。
 *
 * `releases` 最新在前，`seenId` 是最后一条已读公告的 id。
 */
export function countUnread(releases: ReleaseNote[], seenId: string | null): number {
  if (seenId === null) return releases.length; // 从没读过：全部算新
  const seenIndex = releases.findIndex((release) => release.id === seenId);
  // 已读 id 已被移出列表（如旧公告清理）：按 0 处理，避免红点永远消不掉
  return seenIndex === -1 ? 0 : seenIndex;
}