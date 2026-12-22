import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeGraphDetail } from '@/lib/api/knowledge-api';

const { notify, confirm, teamAssets, updateName, t, noAgents } = vi.hoisted(() => ({
  notify: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  confirm: vi.fn(),
  teamAssets: vi.fn(),
  updateName: vi.fn(),
  t: (key: string, opts?: Record<string, unknown>) =>
    opts && 'max' in opts ? `${key}:${String(opts.max)}` : key,
  noAgents: [] as never[],
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t }),
}));
vi.mock('@/services', () => ({
  useTeams: () => ({
    activeTeamId: 'team-1',
    activeTeam: { team_id: 'team-1', name: 'Team 1' },
  }),
  useAgents: () => ({ agents: noAgents }),
}));
vi.mock('@/components/LoginGate', () => ({
  readAuth: () => ({ user_id: 'usr-1' }),
}));
vi.mock('@/lib/tea-bridge', () => ({
  tea: { notify, confirm },
}));
vi.mock('@/lib/api/knowledge-api', () => ({
  knowledgeApi: {
    code: {
      teamAssets,
      updateName,
      agentFixed: vi.fn().mockResolvedValue([]),
    },
  },
}));

import { useCodeSources } from '../useCodeSources';

function detail(patch: Partial<CodeGraphDetail> = {}): CodeGraphDetail {
  return {
    code_graph_id: 'cg-1',
    team_id: 'team-1',
    repo_name: 'https://example.com/org/repo.git',
    repo_url: 'https://example.com/org/repo.git',
    branch: 'main',
    commit_hash: null,
    service_url: null,
    summary: null,
    status: 'ready',
    sync_error: null,
    version: '1',
    owner_user_id: 'usr-1',
    stats: null,
    last_sync_at: null,
    created_at: '',
    updated_at: '',
    ...patch,
  };
}

beforeEach(() => {
  notify.success.mockReset();
  notify.error.mockReset();
  teamAssets.mockReset().mockResolvedValue([detail()]);
  updateName.mockReset();
});

describe('useCodeSources rename', () => {
  it('updates list, detail, and search data after a successful rename', async () => {
    updateName.mockResolvedValue(detail({ repo_name: '我的图谱' }));
    const { result } = renderHook(() => useCodeSources());

    await waitFor(() => expect(result.current.sources).toHaveLength(1));
    expect(result.current.sources[0]!.repo_name).toBe('https://example.com/org/repo.git');
    act(() => result.current.setScopeTab('team'));
    await waitFor(() => {
      expect(result.current.sources).toHaveLength(1);
      expect(result.current.loading).toBe(false);
    });

    act(() => result.current.openDetail('cg-1'));
    expect(result.current.selected).toBeDefined();
    act(() => result.current.openRename(result.current.selected!));
    expect(result.current.renameTarget).toEqual({ cgId: 'cg-1', name: 'org/repo' });

    let ok = false;
    await act(async () => {
      ok = await result.current.handleRename('  我的图谱  ');
    });

    expect(ok).toBe(true);
    expect(updateName).toHaveBeenCalledWith('cg-1', '我的图谱');
    expect(result.current.renameTarget).toBeNull();
    expect(result.current.sources[0]!.repo_name).toBe('我的图谱');
    expect(result.current.selected?.repo_name).toBe('我的图谱');
    expect(result.current.displaySources[0]!.repo_name).toBe('我的图谱');
    expect(notify.success).toHaveBeenCalledWith('code.notify.renamed');

    act(() => result.current.setKeyword('我的图谱'));
    await waitFor(() => expect(result.current.filteredSources).toHaveLength(1));
  });

  it('rejects invalid names client-side without calling the API', async () => {
    const { result } = renderHook(() => useCodeSources());
    await waitFor(() => expect(result.current.sources).toHaveLength(1));

    act(() => result.current.openRename(result.current.sources[0]!));
    let ok = true;
    await act(async () => {
      ok = await result.current.handleRename('   ');
    });

    expect(ok).toBe(false);
    expect(updateName).not.toHaveBeenCalled();
    expect(notify.error).toHaveBeenCalledWith('code.rename.error.empty:100');
    expect(result.current.sources[0]!.repo_name).toBe('https://example.com/org/repo.git');
  });
});