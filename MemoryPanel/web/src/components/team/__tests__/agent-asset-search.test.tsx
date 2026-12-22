/**
 * Agent 新增/编辑弹窗 — 四类资产列表搜索框契约。
 *
 * 覆盖：
 *   1. 四类资产（Wiki / CodeGraph / Skill / ChatMemory）各有一个独立搜索框，
 *      按用户可见字段（名称 / 标识）即时过滤，大小写不敏感；
 *   2. 过滤后已勾选项不丢失，跨分组互不影响；
 *   3. 一键全选 / 清空 / 提交仍基于完整资产池，不受当前过滤词影响；
 *   4. 搜索无匹配时展示空状态；
 *   5. 编辑弹窗保存 diff 时保留被过滤隐藏的已绑定项。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import type { MountableAsset } from '../types';
import CreateAgentDialog from '../CreateAgentDialog';
import AgentEditDialog from '../AgentEditDialog';

const m = vi.hoisted(() => ({
  useTeamAssets: vi.fn(),
  syncChatMemoryBindings: vi.fn(),
  notify: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  updateAgent: vi.fn(),
  listSkillsByAgent: vi.fn(),
  chatMemoryAgentFixed: vi.fn(),
  setAgentFixed: vi.fn(),
  wikiAllocate: vi.fn(),
  wikiUnbind: vi.fn(),
  codeAllocate: vi.fn(),
  codeUnbind: vi.fn(),
  knowledgeAgentFixed: vi.fn(),
  invalidateBackendCache: vi.fn(),
  writeAgentUiMeta: vi.fn((meta: string | undefined, ui: Record<string, string>) =>
    JSON.stringify({ meta: meta ?? '', ui }),
  ),
  readAgentTemplates: vi.fn(() => []),
  createAgentTemplate: vi.fn(),
  deleteAgentTemplate: vi.fn(),
}));

vi.mock('../useAgentAssets', () => ({
  useTeamAssets: m.useTeamAssets,
  syncChatMemoryBindings: m.syncChatMemoryBindings,
}));

vi.mock('@/lib/teamApi', () => ({
  agentsApi: { update: m.updateAgent },
  skillApi: { listByAgent: m.listSkillsByAgent },
  chatMemoryApi: { agentFixed: m.chatMemoryAgentFixed, setAgentFixed: m.setAgentFixed },
}));

vi.mock('@/lib/api/knowledge-api', () => ({
  knowledgeApi: {
    wiki: { allocate: m.wikiAllocate, unbind: m.wikiUnbind },
    code: { allocate: m.codeAllocate, unbind: m.codeUnbind },
    agentFixed: m.knowledgeAgentFixed,
  },
}));

vi.mock('@/lib/tea-bridge', () => ({
  tea: { notify: m.notify, confirm: vi.fn() },
}));

vi.mock('@/services', () => ({
  invalidateBackendCache: m.invalidateBackendCache,
  writeAgentUiMeta: m.writeAgentUiMeta,
  readAgentTemplates: m.readAgentTemplates,
  createAgentTemplate: m.createAgentTemplate,
  deleteAgentTemplate: m.deleteAgentTemplate,
}));

function asset(
  key: string,
  title: string,
  group: string,
  slug = key,
  status?: string,
): MountableAsset {
  return { key, title, group, slug, status };
}

const TEAM_ASSETS = {
  loading: false,
  wikis: [
    asset('wiki-1', 'Wiki Alpha', 'WIKI'),
    asset('wiki-2', 'Wiki Beta', 'WIKI'),
  ],
  codeGraphs: [
    asset('cg-1', 'Code Graph One', 'CODE'),
    asset('cg-2', 'Code Graph Two', 'CODE'),
  ],
  skills: [
    asset('skill-1', 'Skill One', 'SKILL'),
    asset('skill-2', 'Skill Two', 'SKILL'),
  ],
  chatMemories: [
    asset('mem-1', 'Memory One', 'MEMORY'),
    asset('mem-2', 'Memory Two', 'MEMORY'),
  ],
};

const AGENT = {
  agent_id: 'agent-1',
  team_id: 'team-1',
  owner_user_id: 'usr-1',
  name: 'Agent One',
  description: '',
  role_prompt: '',
  rules_prompt: '',
  icon: 'agent',
  accent: 'blue' as const,
  skills: [],
  code_graphs: [],
  llm_wikis: [],
  chat_memories: [],
  metadata_json: '{}',
  created_at_ms: 0,
  updated_at_ms: 0,
};

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  m.useTeamAssets.mockReturnValue(TEAM_ASSETS);
  m.syncChatMemoryBindings.mockResolvedValue(undefined);
  m.notify.success.mockReset();
  m.notify.error.mockReset();
  m.updateAgent.mockReset().mockResolvedValue(undefined);
  m.listSkillsByAgent.mockReset().mockResolvedValue([]);
  m.chatMemoryAgentFixed.mockReset().mockResolvedValue({ items: [] });
  m.setAgentFixed.mockReset().mockResolvedValue(undefined);
  m.wikiAllocate.mockReset().mockResolvedValue(undefined);
  m.wikiUnbind.mockReset().mockResolvedValue(undefined);
  m.codeAllocate.mockReset().mockResolvedValue(undefined);
  m.codeUnbind.mockReset().mockResolvedValue(undefined);
  m.knowledgeAgentFixed.mockReset().mockResolvedValue([]);
  m.invalidateBackendCache.mockReset();
  m.readAgentTemplates.mockReset().mockReturnValue([]);
});

function renderCreate(onCreated = vi.fn()) {
  render(
    <CreateAgentDialog
      team={{ team_id: 'team-1', name: 'Team One' }}
      currentUser="usr-1"
      onClose={vi.fn()}
      onCreated={onCreated}
      busy={false}
    />,
  );
  return onCreated;
}

function openGroup(title: string) {
  fireEvent.click(screen.getByText(title));
}

function searchInput(placeholder: string): HTMLInputElement {
  return screen.getByPlaceholderText(placeholder) as HTMLInputElement;
}

function checkbox(name: string): HTMLInputElement {
  return screen.getByRole('checkbox', { name: new RegExp(name) }) as HTMLInputElement;
}

describe('CreateAgentDialog asset search', () => {
  it('adds an independent search box for each of the four asset types and filters by title/slug', () => {
    renderCreate();
    openGroup('Wiki 知识库');
    openGroup('Code_Graph');
    openGroup('Skill 技能');
    openGroup('Chat_Memory');

    // 四个搜索框均存在
    const wikiInput = searchInput('搜索Wiki 知识库…');
    const codeInput = searchInput('搜索Code_Graph…');
    const skillInput = searchInput('搜索Skill 技能…');
    const memoryInput = searchInput('搜索Chat_Memory…');

    // 按名称（大小写不敏感）过滤，且只影响自身分组
    fireEvent.change(wikiInput, { target: { value: 'BETA' } });
    expect(screen.queryByText('Wiki Alpha')).toBeNull();
    expect(screen.getByText('Wiki Beta')).toBeInTheDocument();
    expect(screen.getByText('Code Graph One')).toBeInTheDocument();
    expect(screen.getByText('Memory One')).toBeInTheDocument();

    // 按可见标识 slug 过滤
    fireEvent.change(codeInput, { target: { value: 'cg-2' } });
    expect(screen.queryByText('Code Graph One')).toBeNull();
    expect(screen.getByText('Code Graph Two')).toBeInTheDocument();

    fireEvent.change(skillInput, { target: { value: 'two' } });
    expect(screen.queryByText('Skill One')).toBeNull();
    expect(screen.getByText('Skill Two')).toBeInTheDocument();

    fireEvent.change(memoryInput, { target: { value: 'memory two' } });
    expect(screen.queryByText('Memory One')).toBeNull();
    expect(screen.getByText('Memory Two')).toBeInTheDocument();
  });

  it('keeps checked items when filtering and submits them with the hidden ones preserved', () => {
    const onCreated = renderCreate();
    openGroup('Wiki 知识库');

    fireEvent.click(checkbox('Wiki Alpha'));
    expect(checkbox('Wiki Alpha')).toBeChecked();

    // 过滤掉已勾选项，再勾选可见项
    fireEvent.change(searchInput('搜索Wiki 知识库…'), { target: { value: 'beta' } });
    expect(screen.queryByText('Wiki Alpha')).toBeNull();
    fireEvent.click(checkbox('Wiki Beta'));
    expect(checkbox('Wiki Beta')).toBeChecked();

    // 清空搜索后两个勾选项都还在
    fireEvent.change(searchInput('搜索Wiki 知识库…'), { target: { value: '' } });
    expect(checkbox('Wiki Alpha')).toBeChecked();
    expect(checkbox('Wiki Beta')).toBeChecked();

    // 填名字提交：被过滤隐藏过的已选项同样进入提交数据
    fireEvent.change(screen.getByPlaceholderText('如 Code Reviewer'), {
      target: { value: 'Reviewer' },
    });
    fireEvent.change(searchInput('搜索Wiki 知识库…'), { target: { value: 'alpha' } });
    expect(screen.queryByText('Wiki Beta')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onCreated.mock.calls[0]![0]).toMatchObject({
      name: 'Reviewer',
      llmWikis: ['wiki-1', 'wiki-2'],
      codeGraphs: [],
      skills: [],
      chatMemories: [],
    });
  });

  it('keeps select-all / clear-all and search empty state working', () => {
    renderCreate();
    openGroup('Wiki 知识库');

    fireEvent.change(searchInput('搜索Wiki 知识库…'), { target: { value: 'no-such-asset' } });
    expect(screen.getByText('没有匹配的资产')).toBeInTheDocument();

    // 全选仍选中完整资产池（不被当前过滤词限制）
    fireEvent.click(screen.getByRole('button', { name: '一键全选' }));
    fireEvent.change(searchInput('搜索Wiki 知识库…'), { target: { value: '' } });
    expect(screen.getAllByText('已选 2 / 共 2')).toHaveLength(4);
    expect(checkbox('Wiki Alpha')).toBeChecked();
    expect(checkbox('Wiki Beta')).toBeChecked();

    // 清空仍清空完整选择集合
    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    expect(screen.getAllByText('已选 0 / 共 2')).toHaveLength(4);
    expect(checkbox('Wiki Alpha')).not.toBeChecked();
  });
});

describe('AgentEditDialog asset search', () => {
  it('filters all four asset groups, preserves bound selections, and keeps hidden selections on save', async () => {
    m.listSkillsByAgent.mockResolvedValue([
      { skill_id: 'skill-fork', name: 'Bound Skill Alpha' },
      { skill_id: 'skill-fork-2', name: 'Bound Skill Beta' },
    ]);
    m.knowledgeAgentFixed.mockResolvedValue([
      { asset_type: 'llm_wiki', knowledge_id: 'wiki-1' },
      { asset_type: 'code_graph', knowledge_id: 'cg-1' },
    ]);
    m.chatMemoryAgentFixed.mockResolvedValue({ items: [{ id: 'mem-1' }] });

    render(<AgentEditDialog agent={AGENT} onClose={vi.fn()} />);

    // 等真实绑定加载完成（骨架消失，四类分组出现）
    await screen.findByText('Wiki 知识库');
    openGroup('Wiki 知识库');
    openGroup('Code_Graph');
    openGroup('Skill 技能');
    openGroup('Chat_Memory');

    // 四类分组各有搜索框
    const wikiInput = searchInput('搜索Wiki 知识库…');
    const codeInput = searchInput('搜索Code_Graph…');
    const skillInput = searchInput('搜索Skill 技能…');
    const memoryInput = searchInput('搜索Chat_Memory…');

    // 已绑定项初始为勾选
    expect(checkbox('Wiki Alpha')).toBeChecked();
    expect(checkbox('Code Graph One')).toBeChecked();

    // 逐类过滤（只影响自身列表）
    fireEvent.change(wikiInput, { target: { value: 'beta' } });
    expect(screen.queryByText('Wiki Alpha')).toBeNull();
    expect(screen.getByText('Wiki Beta')).toBeInTheDocument();

    fireEvent.change(codeInput, { target: { value: 'cg-2' } });
    expect(screen.queryByText('Code Graph One')).toBeNull();
    expect(screen.getByText('Code Graph Two')).toBeInTheDocument();

    fireEvent.change(skillInput, { target: { value: 'beta' } });
    expect(screen.queryByText('Bound Skill Alpha')).toBeNull();
    expect(screen.getByText('Bound Skill Beta')).toBeInTheDocument();

    fireEvent.change(memoryInput, { target: { value: 'memory one' } });
    expect(screen.queryByText('Memory Two')).toBeNull();
    expect(screen.getByText('Memory One')).toBeInTheDocument();

    // 无匹配空状态
    fireEvent.change(skillInput, { target: { value: 'zzz' } });
    expect(screen.getByText('没有匹配的资产')).toBeInTheDocument();

    // 在过滤态下勾选新的 Wiki Beta，随后清空搜索：原已选项仍勾选
    fireEvent.change(wikiInput, { target: { value: 'beta' } });
    fireEvent.click(checkbox('Wiki Beta'));
    fireEvent.change(wikiInput, { target: { value: '' } });
    expect(checkbox('Wiki Alpha')).toBeChecked();
    expect(checkbox('Wiki Beta')).toBeChecked();

    // 再过滤隐藏 Wiki Beta 后保存：已绑定的 Wiki Alpha 不被解绑，新增 Wiki Beta allocate
    fireEvent.change(wikiInput, { target: { value: 'alpha' } });
    expect(screen.queryByText('Wiki Beta')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));

    await waitFor(() => {
      expect(m.wikiAllocate).toHaveBeenCalledWith('team-1', 'wiki-2', 'agent-1');
    });
    expect(m.wikiUnbind).not.toHaveBeenCalled();
    expect(m.codeAllocate).not.toHaveBeenCalled();
    expect(m.codeUnbind).not.toHaveBeenCalled();
    expect(m.syncChatMemoryBindings).not.toHaveBeenCalled();
  });
});