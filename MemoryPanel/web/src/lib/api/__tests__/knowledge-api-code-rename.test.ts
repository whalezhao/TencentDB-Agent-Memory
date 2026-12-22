import { afterEach, describe, expect, it, vi } from 'vitest';
import { knowledgeApi } from '@/lib/api/knowledge-api';
import { setPanelSession, clearPanelSession } from '@/lib/panelSession';

function okResponse(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () =>
      JSON.stringify({ code: 0, message: 'ok', request_id: 'req-1', data }),
  } as Response;
}

afterEach(() => {
  vi.restoreAllMocks();
  clearPanelSession();
});

describe('knowledgeApi.code.updateName', () => {
  it('posts to update-meta with code_graph_id and repo_name', async () => {
    setPanelSession({ instanceId: 'inst-1', userKey: 'key-1' });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      okResponse({
        code_graph_id: 'cg-1',
        team_id: 'team-1',
        repo_name: '我的图谱',
        repo_url: 'https://example.com/org/repo.git',
        branch: 'main',
        status: 'ready',
      }),
    );

    const detail = await knowledgeApi.code.updateName('cg-1', '我的图谱');

    expect(detail.repo_name).toBe('我的图谱');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/v1/knowledge/code-graph/update-meta');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      code_graph_id: 'cg-1',
      repo_name: '我的图谱',
    });
    const headers = init?.headers as Record<string, string>;
    expect(headers['X-Tdai-Service-Id']).toBe('inst-1');
    expect(headers['X-Tdai-User-Key']).toBe('key-1');
  });

  it('surfaces backend validation errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      text: async () =>
        JSON.stringify({ code: 400, message: 'NAME_TOO_LONG', request_id: 'req-2', data: null }),
    } as Response);

    await expect(knowledgeApi.code.updateName('cg-1', 'x')).rejects.toMatchObject({
      code: 400,
      rawMessage: 'NAME_TOO_LONG',
    });
  });
});