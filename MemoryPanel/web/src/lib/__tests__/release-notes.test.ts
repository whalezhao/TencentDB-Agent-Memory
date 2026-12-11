import { beforeEach, describe, expect, it } from 'vitest';
import type { ReleaseNote } from '@/constants/releases';
import { countUnread, readSeenId, seenKeyOf, writeSeenId } from '@/lib/release-notes';

function note(id: string): ReleaseNote {
  return { id, version: id, date: '2026-01-01', title: { zh: '', en: '' }, items: [] };
}

// 最新在前
const releases = [note('3'), note('2'), note('1')];

// 该 vitest/jsdom 环境不提供 window.localStorage，注入内存版实现。
const store = new Map<string, string>();
const fakeStorage = {
  get length() {
    return store.size;
  },
  clear: () => store.clear(),
  getItem: (key: string) => store.get(key) ?? null,
  key: (index: number) => Array.from(store.keys())[index] ?? null,
  removeItem: (key: string) => void store.delete(key),
  setItem: (key: string, value: string) => void store.set(key, value),
} as Storage;

beforeEach(() => {
  store.clear();
  Object.defineProperty(window, 'localStorage', { value: fakeStorage, configurable: true });
});

describe('countUnread', () => {
  it('没有已读记录时全部算未读', () => {
    expect(countUnread(releases, null)).toBe(3);
  });

  it('只统计已读公告之前的新公告', () => {
    expect(countUnread(releases, '2')).toBe(1);
  });

  it('已读到最新时没有未读', () => {
    expect(countUnread(releases, '3')).toBe(0);
  });

  it('已读 id 不在列表里时按 0 处理', () => {
    expect(countUnread(releases, 'removed-release')).toBe(0);
  });

  it('空列表为 0', () => {
    expect(countUnread([], null)).toBe(0);
  });
});

describe('已读状态存储', () => {
  it('按用户隔离读写', () => {
    writeSeenId(seenKeyOf('u1'), '3');
    expect(readSeenId(seenKeyOf('u1'))).toBe('3');
    expect(readSeenId(seenKeyOf('u2'))).toBeNull();
  });
});