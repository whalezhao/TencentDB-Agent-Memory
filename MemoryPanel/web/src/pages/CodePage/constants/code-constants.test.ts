import { describe, expect, it } from 'vitest';
import {
  CODE_GRAPH_NAME_MAX_LENGTH,
  formatRepoName,
  validateCodeGraphName,
} from './code-constants';

describe('validateCodeGraphName', () => {
  it('trims whitespace and accepts normal names', () => {
    expect(validateCodeGraphName('  我的图谱  ')).toEqual({ ok: true, name: '我的图谱' });
    expect(validateCodeGraphName('org/repo')).toEqual({ ok: true, name: 'org/repo' });
  });

  it('accepts names at the max length and rejects longer ones', () => {
    const max = '图'.repeat(CODE_GRAPH_NAME_MAX_LENGTH);
    expect(validateCodeGraphName(max)).toEqual({ ok: true, name: max });
    expect(validateCodeGraphName('图'.repeat(CODE_GRAPH_NAME_MAX_LENGTH + 1))).toEqual({
      ok: false,
      reason: 'tooLong',
    });
  });

  it('rejects empty, control chars, and dot-only names', () => {
    expect(validateCodeGraphName('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(validateCodeGraphName('a\nb')).toEqual({ ok: false, reason: 'invalid' });
    expect(validateCodeGraphName('bad\u0000')).toEqual({ ok: false, reason: 'invalid' });
    expect(validateCodeGraphName('.')).toEqual({ ok: false, reason: 'invalid' });
    expect(validateCodeGraphName('..')).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('formatRepoName compatibility', () => {
  it('falls back to URL parsing for legacy repo_name URLs and shows custom display names as-is', () => {
    expect(formatRepoName('https://example.com/org/repo.git', '')).toBe('org/repo');
    expect(formatRepoName('我的图谱', 'https://example.com/org/repo.git')).toBe('我的图谱');
  });
});