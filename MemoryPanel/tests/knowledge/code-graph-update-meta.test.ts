import { Hono, type MiddlewareHandler } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { registerKnowledgeCodeGraphRoutes } from '../../src/panel/http/routes/knowledge/code-graph-routes.js';

vi.mock('../../src/panel/http/middleware/validate-panel-headers.js', () => ({
  validatePanelMetaHeaders: (): MiddlewareHandler => (context, next) => {
    context.set('panelMeta', {
      instanceId: 'test-instance', gatewayEndpoint: 'https://example.invalid', gatewayApiKey: '',
      userKey: 'test-user-key',
    });
    return next();
  },
}));

const { requireKnowledgeReadMock } = vi.hoisted(() => ({ requireKnowledgeReadMock: vi.fn() }));
vi.mock('../../src/panel/http/routes/knowledge/common.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/panel/http/routes/knowledge/common.js')>()),
  requireKnowledgeRead: (...args: unknown[]) => requireKnowledgeReadMock(...args),
}));

const detail = {
  code_graph_id: 'cg-1',
  team_id: 'team-1',
  repo_name: 'My Repo',
  repo_url: 'https://example.com/org/repo.git',
  branch: 'main',
  status: 'ready',
};

function setup() {
  const codeGraphUpdateMeta = vi.fn().mockResolvedValue(detail);
  const invoke = vi.fn().mockResolvedValue({ code: 0, message: 'ok', request_id: 'r', data: {} });
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const app = new Hono();
  registerKnowledgeCodeGraphRoutes(app, {
    knowledgeClientFactory: () => ({ codeGraphUpdateMeta }),
    metaKernel: { invoke },
    logger,
  } as unknown as PanelDeps);
  return { app, codeGraphUpdateMeta, invoke, logger };
}

async function post(app: Hono, body: Record<string, unknown>) {
  return app.request('/knowledge/code-graph/update-meta', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  requireKnowledgeReadMock.mockReset();
  requireKnowledgeReadMock.mockResolvedValue({
    userId: 'usr-1',
    asset: { asset_id: 'cg-1', team_id: 'team-1', name: 'old name', visibility: 'team', status: 'active' },
  });
});

describe('POST /api/v1/knowledge/code-graph/update-meta', () => {
  it('trims the name, persists in KS, and syncs the meta asset name', async () => {
    const { app, codeGraphUpdateMeta, invoke } = setup();
    const res = await post(app, { code_graph_id: 'cg-1', repo_name: '  My Repo  ' });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { code: number; data: { repo_name: string } };
    expect(body.code).toBe(0);
    expect(body.data.repo_name).toBe('My Repo');
    expect(codeGraphUpdateMeta).toHaveBeenCalledWith('cg-1', { repo_name: 'My Repo' });
    expect(invoke).toHaveBeenCalledWith(
      'asset/update',
      { asset_id: 'cg-1', name: 'My Repo' },
      expect.anything(),
    );
    expect(requireKnowledgeReadMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      'cg-1',
      { action: 'write', allowInFlightCodeOwner: true },
    );
  });

  it('skips meta update for unregistered/in-flight code graphs', async () => {
    requireKnowledgeReadMock.mockResolvedValue({ userId: 'usr-1' });
    const { app, codeGraphUpdateMeta, invoke } = setup();
    const res = await post(app, { code_graph_id: 'cg-1', repo_name: 'New' });
    expect(res.status).toBe(200);
    expect(codeGraphUpdateMeta).toHaveBeenCalledWith('cg-1', { repo_name: 'New' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('accepts multi-byte names up to the 100-character limit', async () => {
    const { app, codeGraphUpdateMeta } = setup();
    const name = '图'.repeat(100);
    codeGraphUpdateMeta.mockResolvedValue({ ...detail, repo_name: name });
    const res = await post(app, { code_graph_id: 'cg-1', repo_name: name });
    expect(res.status).toBe(200);
    expect(codeGraphUpdateMeta).toHaveBeenCalledWith('cg-1', { repo_name: name });
  });

  it('rejects missing/empty, over-long, control-char and traversal-like names', async () => {
    const { app, codeGraphUpdateMeta } = setup();
    for (const repo_name of [undefined, '', '   ', 'a'.repeat(101), 'a\nb', 'bad\u0000', '.', '..']) {
      const res = await post(app, { code_graph_id: 'cg-1', repo_name });
      expect(res.status).toBe(400);
    }
    expect(codeGraphUpdateMeta).not.toHaveBeenCalled();
  });

  it('rejects immutable identity fields and missing code_graph_id', async () => {
    const { app, codeGraphUpdateMeta } = setup();
    expect((await post(app, { repo_name: 'New' })).status).toBe(400);
    expect(
      (await post(app, { code_graph_id: 'cg-1', repo_name: 'New', repo_url: 'https://x/y.git' })).status,
    ).toBe(400);
    expect((await post(app, { code_graph_id: 'cg-1', repo_name: 'New', branch: 'dev' })).status).toBe(400);
    expect(codeGraphUpdateMeta).not.toHaveBeenCalled();
  });

  it('keeps KS success when best-effort meta asset update fails', async () => {
    const { app, codeGraphUpdateMeta, invoke, logger } = setup();
    invoke.mockResolvedValue({ code: 403, message: 'FORBIDDEN', request_id: 'r', data: null });
    const res = await post(app, { code_graph_id: 'cg-1', repo_name: 'New' });
    expect(res.status).toBe(200);
    expect(codeGraphUpdateMeta).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalled();
  });
});