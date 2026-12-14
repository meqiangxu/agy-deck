import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonApiError,
  archiveSession,
  createDaemonApiClient,
  createSession,
  decideApproval,
  fetchSessionDiff,
  fetchSessions,
  isRouteUnavailableError,
  postSessionHandoff,
  postSessionReply,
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
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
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

  it('fetches session diff and posts session reply with trimmed IDs and signal', async () => {
    const controller = new AbortController();
    const diffPayload = {
      sessionId: 'sess/1',
      diff: 'diff --git a/a.ts b/a.ts\n+console.log(1);',
      dirtyFiles: ['a.ts'],
      untrackedFiles: [{ path: 'b.ts', content: 'export const x = 1;' }],
    };
    const replyPayload = {
      ok: true,
      sessionId: 'sess/1',
      repliedAt: 1_700_000_000_000,
    };

    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse(diffPayload))
      .mockResolvedValueOnce(jsonResponse(replyPayload));

    const client = createDaemonApiClient({
      baseUrl: 'http://127.0.0.1:4099',
      fetch: fetchMock,
    });

    const diff = await client.getSessionDiff('  sess/1  ', controller.signal);
    expect(diff).toEqual(diffPayload);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:4099/api/sessions/sess%2F1/diff',
      expect.objectContaining({
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      }),
    );

    const reply = await client.postSessionReply(
      '  sess/1  ',
      { message: 'Fix the failing test' },
      controller.signal,
    );
    expect(reply).toEqual(replyPayload);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:4099/api/sessions/sess%2F1/reply',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ message: 'Fix the failing test' }),
        signal: controller.signal,
      }),
    );
  });

  it('rejects invalid session IDs and reply inputs before fetching', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const client = createDaemonApiClient({
      baseUrl: 'http://127.0.0.1:4099',
      fetch: fetchMock,
    });

    await expect(client.getSessionDiff('   ')).rejects.toThrow();
    await expect(
      client.postSessionReply('   ', { message: 'hello' }),
    ).rejects.toThrow();
    await expect(
      client.postSessionReply('sess-1', { message: '   ' }),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('classifies 404/501 as DaemonApiError.isUnavailable for JSON and non-JSON', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ error: 'Not found', code: 'NOT_FOUND' }, 404),
      )
      .mockResolvedValueOnce(
        jsonResponse({ error: 'Not implemented', code: 'NYI' }, 501),
      )
      .mockResolvedValueOnce(
        new Response('<html>Not Found</html>', {
          status: 404,
          statusText: 'Not Found',
        }),
      )
      .mockResolvedValueOnce(
        new Response('Gateway error', {
          status: 502,
          statusText: 'Bad Gateway',
        }),
      );

    const client = createDaemonApiClient({
      baseUrl: 'http://127.0.0.1:4099',
      fetch: fetchMock,
    });

    await expect(client.getSessionDiff('s-1')).rejects.toMatchObject({
      name: 'DaemonApiError',
      status: 404,
      code: 'NOT_FOUND',
      message: 'Not found',
      isUnavailable: true,
    } satisfies Partial<DaemonApiError>);

    await expect(
      client.postSessionReply('s-1', { message: 'hello' }),
    ).rejects.toMatchObject({
      name: 'DaemonApiError',
      status: 501,
      code: 'NYI',
      message: 'Not implemented',
      isUnavailable: true,
    } satisfies Partial<DaemonApiError>);

    await expect(client.getSessionDiff('s-1')).rejects.toMatchObject({
      name: 'DaemonApiError',
      status: 404,
      message: 'Not Found',
      isUnavailable: true,
    } satisfies Partial<DaemonApiError>);

    await expect(client.getSessionDiff('s-1')).rejects.toMatchObject({
      name: 'DaemonApiError',
      status: 502,
      message: 'Bad Gateway',
      isUnavailable: false,
    } satisfies Partial<DaemonApiError>);

    expect(new DaemonApiError('err', 500).isUnavailable).toBe(false);
  });

  it('throws requestJson errors for empty, non-JSON, and invalid 2xx bodies', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('', { status: 200 }))
      .mockResolvedValueOnce(new Response('not-json', { status: 200 }))
      .mockResolvedValueOnce(jsonResponse({ unexpected: true }));

    const client = createDaemonApiClient({
      baseUrl: 'http://127.0.0.1:4099',
      fetch: fetchMock,
    });

    await expect(client.getSessionDiff('s-1')).rejects.toThrow(
      /Empty response body/,
    );
    await expect(
      client.postSessionReply('s-1', { message: 'hi' }),
    ).rejects.toThrow(/Invalid JSON response/);
    await expect(client.getSessionDiff('s-1')).rejects.toThrow(
      /Invalid daemon response schema/,
    );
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

describe('standalone session action helpers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses VITE_DAEMON_BASE_URL when options.baseUrl is omitted', async () => {
    vi.stubEnv('VITE_DAEMON_BASE_URL', 'http://127.0.0.1:5199/');
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          sessionId: 's-1',
          diff: '',
          dirtyFiles: [],
          untrackedFiles: [],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          sessionId: 's-1',
          repliedAt: 1_700_000_000_000,
        }),
      );

    await fetchSessionDiff('s-1', { fetch: fetchMock });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:5199/api/sessions/s-1/diff',
      expect.objectContaining({ method: 'GET' }),
    );

    await postSessionReply(
      's-1',
      { message: 'Run tests' },
      { fetch: fetchMock },
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:5199/api/sessions/s-1/reply',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('prefers explicit options.baseUrl over VITE_DAEMON_BASE_URL', async () => {
    vi.stubEnv('VITE_DAEMON_BASE_URL', 'http://127.0.0.1:5199');
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      jsonResponse({
        sessionId: 's-1',
        diff: '',
        dirtyFiles: [],
        untrackedFiles: [],
      }),
    );

    await fetchSessionDiff('s-1', {
      baseUrl: 'http://127.0.0.1:6200/',
      fetch: fetchMock,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:6200/api/sessions/s-1/diff',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('falls back to same-origin relative URL in browser and 127.0.0.1:4099 in Node', async () => {
    vi.stubEnv('VITE_DAEMON_BASE_URL', '');
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          sessionId: 's-1',
          repliedAt: 1_700_000_000_000,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          sessionId: 's-1',
          diff: '',
          dirtyFiles: [],
          untrackedFiles: [],
        }),
      );

    await postSessionReply(
      's-1',
      { message: 'Browser same-origin' },
      { fetch: fetchMock },
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/sessions/s-1/reply',
      expect.objectContaining({ method: 'POST' }),
    );

    vi.stubGlobal('window', undefined);
    await fetchSessionDiff('s-1', { fetch: fetchMock });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:4099/api/sessions/s-1/diff',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('posts session handoff and creates sessions with validation and error propagation', async () => {
    const childSession = {
      id: 'sess-child-1',
      title: 'Child Session',
      cwd: '/workspace/repo',
      isWorktree: false,
      status: 'running' as const,
      currentAction: 'Starting...',
      contextUsagePct: 5,
      dirtyFiles: [],
      conflictWithSessionIds: [],
      parentSessionId: 'sess-parent-1',
      updatedAt: 1_700_000_000_100,
    };

    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          parentSessionId: 'sess-parent-1',
          childSession,
          summary: 'Summary of prior work',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ ok: true, session: childSession }, 201),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { error: 'agy binary not found', code: 'LAUNCH_FAILED' },
          503,
        ),
      );

    const handoffResult = await postSessionHandoff(
      '  sess-parent-1  ',
      { targetCwd: '/workspace/repo', prompt: 'Continue tests' },
      { baseUrl: 'http://127.0.0.1:4099', fetch: fetchMock },
    );
    expect(handoffResult.parentSessionId).toBe('sess-parent-1');
    expect(handoffResult.childSession.id).toBe('sess-child-1');
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:4099/api/sessions/sess-parent-1/handoff',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          targetCwd: '/workspace/repo',
          prompt: 'Continue tests',
        }),
      }),
    );

    const createdResult = await createSession(
      { cwd: '/workspace/repo', prompt: 'Fix bug #13', title: 'Fix #13' },
      { baseUrl: 'http://127.0.0.1:4099', fetch: fetchMock },
    );
    expect(createdResult.session.id).toBe('sess-child-1');
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:4099/api/sessions',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          cwd: '/workspace/repo',
          prompt: 'Fix bug #13',
          title: 'Fix #13',
        }),
      }),
    );

    await expect(
      postSessionHandoff('   ', {}, { fetch: fetchMock }),
    ).rejects.toThrow();
    await expect(
      createSession({ cwd: '   ', prompt: 'hello' }, { fetch: fetchMock }),
    ).rejects.toThrow();

    await expect(
      createSession(
        { cwd: '/workspace/repo', prompt: 'hello' },
        { baseUrl: 'http://127.0.0.1:4099', fetch: fetchMock },
      ),
    ).rejects.toMatchObject({
      name: 'DaemonApiError',
      status: 503,
      code: 'LAUNCH_FAILED',
      message: 'agy binary not found',
    });
  });

  it('classifies route-unavailable vs missing-session errors accurately', () => {
    expect(
      isRouteUnavailableError(new DaemonApiError('Not implemented', 501)),
    ).toBe(true);
    expect(
      isRouteUnavailableError(
        new DaemonApiError('Unimplemented', 501, 'NOT_IMPLEMENTED'),
      ),
    ).toBe(true);
    expect(isRouteUnavailableError(new DaemonApiError('Not found', 404))).toBe(
      true,
    );
    expect(isRouteUnavailableError(new DaemonApiError('Not Found', 404))).toBe(
      true,
    );
    expect(isRouteUnavailableError(new DaemonApiError('HTTP 404', 404))).toBe(
      true,
    );
    expect(
      isRouteUnavailableError(
        new DaemonApiError('Not found', 404, 'NOT_FOUND'),
      ),
    ).toBe(true);
    expect(
      isRouteUnavailableError(
        new DaemonApiError('Custom message', 404, 'ROUTE_NOT_FOUND'),
      ),
    ).toBe(true);

    expect(
      isRouteUnavailableError(
        new DaemonApiError('Not found', 404, 'SESSION_NOT_FOUND'),
      ),
    ).toBe(false);
    expect(
      isRouteUnavailableError(
        new DaemonApiError('Session "s-1" not found', 404, 'NOT_FOUND'),
      ),
    ).toBe(false);
    expect(
      isRouteUnavailableError(
        new DaemonApiError('Approval not found', 404, 'APPROVAL_NOT_FOUND'),
      ),
    ).toBe(false);
    expect(
      isRouteUnavailableError(new DaemonApiError('Bad Gateway', 502)),
    ).toBe(false);
    expect(isRouteUnavailableError(new Error('Not found'))).toBe(false);
  });
});
