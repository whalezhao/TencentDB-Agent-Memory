import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { CodeRenameModal } from '../code-rename-modal';
import { CodeDetailView } from '../code-detail-view';
import type { CodeSourcesStore } from '../../hooks/useCodeSources';
import type { CodeGraphDetail } from '@/lib/api/knowledge-api';

function detail(patch: Partial<CodeGraphDetail> = {}): CodeGraphDetail {
  return {
    code_graph_id: 'cg-1',
    team_id: 'team-1',
    repo_name: 'org/repo',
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

describe('CodeRenameModal', () => {
  it('trims the name and submits it', async () => {
    await i18n.changeLanguage('zh-CN');
    const onSubmit = vi.fn().mockResolvedValue(true);
    render(
      <CodeRenameModal initialName="old-name" saving={false} onClose={vi.fn()} onSubmit={onSubmit} />,
    );

    const input = screen.getByDisplayValue('old-name');
    fireEvent.change(input, { target: { value: '  新名称  ' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('新名称'));
  });

  it('blocks empty and over-long names with an error message', async () => {
    await i18n.changeLanguage('zh-CN');
    const onSubmit = vi.fn();
    render(
      <CodeRenameModal initialName="old-name" saving={false} onClose={vi.fn()} onSubmit={onSubmit} />,
    );
    const input = screen.getByDisplayValue('old-name');

    fireEvent.change(input, { target: { value: '   ' } });
    expect(screen.getByText('名称不能为空')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();

    fireEvent.change(input, { target: { value: '图'.repeat(101) } });
    expect(screen.getByText('名称不能超过 100 个字符')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe('CodeDetailView rename entry', () => {
  it('opens the rename dialog from the detail header with the current display name', async () => {
    await i18n.changeLanguage('zh-CN');
    const selected = detail({ repo_name: '我的图谱' });
    const openRename = vi.fn();
    const store = {
      setSubView: vi.fn(),
      selected,
      handleSync: vi.fn(),
      openRename,
      searchQuery: '',
      setSearchQuery: vi.fn(),
      searching: false,
      searchResult: '',
      handleSearch: vi.fn(),
      exploreQuery: '',
      setExploreQuery: vi.fn(),
      exploring: false,
      exploreResult: '',
      handleExplore: vi.fn(),
      currentUser: 'usr-1',
      handleToggleVisibility: vi.fn(),
    } as unknown as CodeSourcesStore;

    render(<CodeDetailView store={store} />);
    fireEvent.click(screen.getByRole('button', { name: /编辑名称/ }));

    expect(openRename).toHaveBeenCalledWith(selected);
  });
});