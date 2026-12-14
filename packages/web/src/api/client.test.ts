import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonApiError,
  archiveSession,
  createDaemonApiClient,
  decideApproval,
  fetchSessions,
  seedMockData,
} from './client.js';

const APPROVAL_UUID = '11111111-1111-4111-8111-111111111111';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('createDaemonApiClient', () => {
  it('fetches sessions and validates response schema', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      jsonResponse({
        sessions: [],
        approvals: [],
      }),
    );

    const client = createDaemonApiClient({
      baseUrl: 'http://127.0.0.1:4099',
      fetch: fetchMock,
    });

    const result = await client.getSessions();
    expect(result).toEqual({ sessions: [], approvals: [] });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4099/api/sessions',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('submits approval decisions, archives sessions, and seeds mock data', async () => {
    const sampleSession = {
      id: 'sess-1',
      title: 'Test Session',
      cwd: '/workspace/repo',
      isWorktree: false,
      status: 'archived' as const,
      currentAction: 'Archived',
      contextUsagePct: 12,
      dirtyFiles: [],
      conflictWithSessionIds: [],
      updatedAt: 1_700_000_000_000,
    };
    const sampleApproval = {
      id: APPROVAL_UUID,
      sessionId: 'sess-1',
      cwd: '/workspace/repo',
      toolName: 'run_command',
      toolInput: { command: 'pnpm test' },
      status: 'approved' as const,
      reason: 'Looks safe',
      createdAt: 1_700_000_000_000,
    };

    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ ok: true, approval: sampleApproval }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true, session: sampleSession }))
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          sessions: [sampleSession],
          approvals: [sampleApproval],
        }),
      );

    const client = createDaemonApiClient({
      baseUrl: 'http://127.0.0.1:4099',
      fetch: fetchMock,
    });

    const decided = await client.decideApproval(APPROVAL_UUID, {
      decision: 'allow',
      reason: 'Looks safe',
    });
    expect(decided.approval.status).toBe('approved');
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      `http://127.0.0.1:4099/api/approvals/${APPROVAL_UUID}/decide`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ decision: 'allow', reason: 'Looks safe' }),
      }),
    );

    const archived = await client.archiveSession('sess-1');
    expect(archived.session.status).toBe('archived');
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:4099/api/sessions/sess-1/archive',
      expect.objectContaining({ method: 'POST' }),
    );

    const mocked = await client.seedMockData();
    expect(mocked.sessions).toHaveLength(1);
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'http://127.0.0.1:4099/api/debug/mock',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('throws DaemonApiError on structured HTTP errors', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      jsonResponse(
        {
          error: 'Approval not found',
          code: 'APPROVAL_NOT_FOUND',
        },
        404,
      ),
    );

    const client = createDaemonApiClient({
      baseUrl: 'http://127.0.0.1:4099',
      fetch: fetchMock,
    });

    await expect(
      client.decideApproval(APPROVAL_UUID, { decision: 'deny' }),
    ).rejects.toMatchObject({
      name: 'DaemonApiError',
      message: 'Approval not found',
      status: 404,
      code: 'APPROVAL_NOT_FOUND',
    } satisfies Partial<DaemonApiError>);
  });

  it('rejects invalid response schemas and invalid IDs', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(jsonResponse({ unexpected: true }));

    const client = createDaemonApiClient({
      baseUrl: 'http://127.0.0.1:4099',
      fetch: fetchMock,
    });

    await expect(client.getSessions()).rejects.toThrow(
      /Invalid daemon response schema/,
    );
    await expect(
      client.decideApproval('not-a-uuid', { decision: 'allow' }),
    ).rejects.toThrow();
    await expect(client.archiveSession('   ')).rejects.toThrow();
  });

  it('rejects empty or malformed JSON 200 response bodies', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('', { status: 200 }))
      .mockResolvedValueOnce(new Response('   ', { status: 200 }))
      .mockResolvedValueOnce(new Response('{not-json', { status: 200 }));

    const client = createDaemonApiClient({
      baseUrl: 'http://127.0.0.1:4099',
      fetch: fetchMock,
    });

    await expect(client.getSessions()).rejects.toThrow(
      /Empty response body \(HTTP 200\)/,
    );
    await expect(client.getSessions()).rejects.toThrow(
      /Empty response body \(HTTP 200\)/,
    );
    await expect(client.getSessions()).rejects.toThrow(
      /Invalid JSON response from daemon \(HTTP 200\)/,
    );
  });

  it('falls back to statusText or HTTP status for non-schema errors', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response('upstream timeout', {
          status: 504,
          statusText: 'Gateway Timeout',
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ unexpected: true }), {
          status: 502,
          statusText: '',
          headers: { 'content-type': 'application/json' },
        }),
      );

    const client = createDaemonApiClient({
      baseUrl: 'http://127.0.0.1:4099',
      fetch: fetchMock,
    });

    await expect(client.getSessions()).rejects.toMatchObject({
      name: 'DaemonApiError',
      status: 504,
      message: 'Gateway Timeout',
      code: undefined,
    });
    await expect(client.getSessions()).rejects.toMatchObject({
      name: 'DaemonApiError',
      status: 502,
      message: 'HTTP 502',
      code: undefined,
    });
  });
});

describe('default daemon API convenience functions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('delegates fetchSessions, decideApproval, archiveSession, and seedMockData', async () => {
    const sampleSession = {
      id: 'sess-1',
      title: 'Test Session',
      cwd: '/workspace/repo',
      isWorktree: false,
      status: 'archived' as const,
      currentAction: 'Archived',
      contextUsagePct: 12,
      dirtyFiles: [],
      conflictWithSessionIds: [],
      updatedAt: 1_700_000_000_000,
    };
    const sampleApproval = {
      id: APPROVAL_UUID,
      sessionId: 'sess-1',
      cwd: '/workspace/repo',
      toolName: 'run_command',
      toolInput: { command: 'pnpm test' },
      status: 'approved' as const,
      reason: 'Looks safe',
      createdAt: 1_700_000_000_000,
    };

    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse({ sessions: [], approvals: [] }))
      .mockResolvedValueOnce(
        jsonResponse({ ok: true, approval: sampleApproval }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true, session: sampleSession }))
      .mockResolvedValueOnce(
        jsonResponse({ ok: true, sessions: [], approvals: [] }),
      );

    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchSessions()).resolves.toEqual({
      sessions: [],
      approvals: [],
    });
    await expect(
      decideApproval(APPROVAL_UUID, { decision: 'allow' }),
    ).resolves.toMatchObject({ ok: true, approval: sampleApproval });
    await expect(archiveSession('sess-1')).resolves.toMatchObject({
      ok: true,
      session: sampleSession,
    });
    await expect(seedMockData()).resolves.toEqual({
      ok: true,
      sessions: [],
      approvals: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(new DaemonApiError('test', 500).status).toBe(500);
  });
});
