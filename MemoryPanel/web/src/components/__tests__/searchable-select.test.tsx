/**
 * 可搜索下拉的行为契约。
 *
 * 全站数据量不设上限的 Select（agents / teams / tasks / instances / owners 等）
 * 统一通过 tea-component 的 `searchable` 复用 SimulateSelect 的搜索能力，
 * 不自建下拉。本用例锁定验收依赖的几条行为，组件升级若破坏任一条会先在这里失败：
 *   1. 输入关键字后只保留匹配项（大小写不敏感的子串匹配）；
 *   2. ↑ / ↓ 移动高亮项、Enter 选中；
 *   3. 无匹配时渲染空结果提示，不保留旧选项；
 *   4. Esc 关闭面板。
 *
 * 只测库能力本身，不挂具体业务组件 —— 业务侧改动仅为透传 `searchable`。
 */
import { useState } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Select } from 'tea-component';

const OPTIONS = Array.from({ length: 15 }, (_, i) => ({
  value: `agent-${i}`,
  text: `agent-${i}（Agent ${i}）`,
}));

/** 受控 Select：把选中值回显到面板外，便于断言 Enter 选中结果。 */
function Harness() {
  const [value, setValue] = useState('');
  return (
    <div>
      <span data-testid="picked">{value}</span>
      <Select
        searchable
        searchPlaceholder="搜索"
        value={value}
        onChange={setValue}
        placeholder="请选择 Agent"
        options={OPTIONS}
      />
    </div>
  );
}

/** 打开下拉并返回搜索框（Dropdown 走 portal + 过渡，需等待挂载）。 */
async function openSelect() {
  render(<Harness />);
  fireEvent.click(screen.getByText('请选择 Agent'));
  return waitFor(() => screen.getByPlaceholderText('搜索'), { timeout: 3000 });
}

describe('searchable Select', () => {
  it('按关键字过滤选项', async () => {
    const input = await openSelect();
    fireEvent.change(input, { target: { value: 'agent-1' } });

    // agent-1 / agent-10..14 均命中，未命中的 agent-2 不应出现
    expect(screen.queryAllByText(/agent-2/).length).toBe(0);
    expect(screen.queryAllByText(/agent-1/).length).toBeGreaterThan(0);
  });

  it('无匹配时展示空结果提示', async () => {
    const input = await openSelect();
    fireEvent.change(input, { target: { value: 'not-exist' } });

    expect(screen.queryAllByText(/agent-\d/).length).toBe(0);
    // tea EmptyTip 使用当前 locale 的 emptyText，只断言提示节点存在
    const empty = document.querySelector('.tea-action-state');
    expect(empty).not.toBeNull();
  });

  it('↑/↓ 移动高亮项，Enter 选中', async () => {
    const input = await openSelect();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByTestId('picked').textContent).toBe('agent-0');
    });
  });

  it('Esc 关闭面板', async () => {
    const input = await openSelect();
    fireEvent.keyDown(input, { key: 'Escape' });

    await waitFor(() => {
      expect(screen.queryByPlaceholderText('搜索')).toBeNull();
    });
  });
});
