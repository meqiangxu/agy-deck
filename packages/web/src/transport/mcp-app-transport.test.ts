import {
  type ApprovalRequest,
  type GetSessionsResponse,
  type SessionState,
} from '@agy-deck/shared';
import { act, renderHook } from '@testing-library/react';
import { dashboardStore } from '../store/dashboard-store.js';
import { useDaemonConnection } from '../ws/use-daemon-connection.js';
import { resetDashboardTransport, setDashboardTransport } from './registry.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DaemonApiError } from '../api/client.js';
import {
  type McpAppLike,
  McpAppTransport,
  type VisibilityDocumentLike,
  toFileUri,
} from './mcp-app-transport.js';

const NOW = 1_735_000_000_000;

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: 'sess-1',
    title: 'Fix transport',
    cwd: '/repo/app',
    isWorktree: false,
    status: 'running',
    currentAction: 'Running tests',
    contextUsagePct: 25,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: NOW,
    ...overrides,
  };
}

function makeApproval(
  overrides: Partial<ApprovalRequest> = {},
): ApprovalRequest {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    sessionId: 'sess-1',
    cwd: '/repo/app',
    toolName: 'run_command',
    toolInput: { command: 'pnpm test' },
    status: 'pending',
    createdAt: NOW,
    ...overrides,
  };
}

function makeSnapshot(
  sessions: SessionState[] = [makeSession()],
  approvals: ApprovalRequest[] = [],
): GetSessionsResponse {
  return { sessions, approvals };
}

function createFakeDocument(initialHidden = false): {
  doc: VisibilityDocumentLike;
  setHidden: (hidden: boolean) => void;
} {
  let hidden = initialHidden;
  const listeners = new Set<() => void>();

  const doc: VisibilityDocumentLike = {
    get hidden() {
      return hidden;
    },
    addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
    ) {
      if (type === 'visibilitychange' && typeof listener === 'function') {
        listeners.add(listener as () => void);
      }
    },
    removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
    ) {
      if (type === 'visibilitychange' && typeof listener === 'function') {
        listeners.delete(listener as () => void);
      }
    },
  };

  return {
    doc,
    setHidden(next: boolean) {
      hidden = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

function createFakeApp() {
  const callOrder: string[] = [];
  let hostContext: ReturnType<McpAppLike['getHostContext']>;
  let hostCapabilities: ReturnType<McpAppLike['getHostCapabilities']>;

  const connectMock = vi.fn(() => {
    callOrder.push('connect');
    return Promise.resolve();
  });
  const callServerToolMock = vi.fn<McpAppLike['callServerTool']>();
  const requestMock = vi.fn<McpAppLike['request']>();

  const app: McpAppLike = {
    ontoolinput: undefined,
    ontoolresult: undefined,
    ontoolcancelled: undefined,
    onhostcontextchanged: undefined,
    connect: connectMock,
    getHostContext: vi.fn(() => hostContext),
    getHostCapabilities: vi.fn(() => hostCapabilities),
    callServerTool: callServerToolMock,
    request: requestMock,
  };

  return {
    app,
    connectMock,
    callServerToolMock,
    requestMock,
    callOrder,
    setHostContext(next: ReturnType<McpAppLike['getHostContext']>) {
      hostContext = next;
    },
    setHostCapabilities(next: ReturnType<McpAppLike['getHostCapabilities']>) {
      hostCapabilities = next;
    },
  };
}

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

describe('toFileUri', () => {
  it('converts POSIX and Windows paths to file:// URIs', () => {
    expect(toFileUri('/repo/src/my file.ts')).toBe(
      'file:///repo/src/my%20file.ts',
    );
    expect(toFileUri('C:\\repo\\src\\app.ts')).toBe(
      'file:///C:/repo/src/app.ts',
    );
    expect(toFileUri('file:///already/uri.ts')).toBe('file:///already/uri.ts');
    expect(toFileUri('relative/path.ts')).toBeNull();
    expect(toFileUri('   ')).toBeNull();
  });
});

describe('McpAppTransport', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['NOT_FOUND', 404],
    ['CONFLICT', 409],
  ] as const)(
    'maps daemon approval error %s for reconciliation',
    async (code, status) => {
      const fake = createFakeApp();
      const transport = new McpAppTransport({ app: fake.app });
      fake.callServerToolMock.mockResolvedValue({
        isError: true,
        structuredContent: { error: 'Stale approval', code },
      });
      await expect(
        transport.decideApproval(makeApproval().id, { decision: 'allow' }),
      ).rejects.toMatchObject({ status, code });
    },
  );

  it('keeps a newer mutation or host snapshot ahead of a delayed poll', async () => {
    const fake = createFakeApp();
    const transport = new McpAppTransport({ app: fake.app });
    const onSnapshot = vi.fn();
    const stale = { structuredContent: makeSnapshot() };
    let finish!: (value: typeof stale) => void;
    fake.callServerToolMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const unsubscribe = transport.subscribe({
      onEvent: vi.fn(),
      onStatusChange: vi.fn(),
      onSnapshot,
    });
    await flushMicrotasks();
    const session = makeSession({ id: 'new' });
    fake.callServerToolMock.mockResolvedValueOnce({
      structuredContent: { ok: true, session },
    });
    await transport.createSession({ cwd: '/repo', prompt: 'start' });
    finish(stale);
    await flushMicrotasks();
    expect(onSnapshot).not.toHaveBeenCalled();

    fake.callServerToolMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(1500);
    const current = makeSnapshot([session]);
    fake.app.ontoolresult?.({ structuredContent: current, content: [] });
    finish(stale);
    await flushMicrotasks();
    expect(onSnapshot).toHaveBeenCalledTimes(1);
    expect(onSnapshot).toHaveBeenCalledWith(current);
    unsubscribe();
  });

  it('queues a fresh explicit read behind a superseded poll', async () => {
    const fake = createFakeApp();
    const transport = new McpAppTransport({ app: fake.app });
    const onSnapshot = vi.fn();
    const stale = { structuredContent: makeSnapshot([], [makeApproval()]) };
    let finish!: (value: typeof stale) => void;
    fake.callServerToolMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce({ structuredContent: makeSnapshot() });
    const unsubscribe = transport.subscribe({
      onEvent: vi.fn(),
      onStatusChange: vi.fn(),
      onSnapshot,
    });
    await flushMicrotasks();
    const refresh = transport.getSessions();
    await flushMicrotasks();
    expect(fake.callServerToolMock).toHaveBeenCalledTimes(1);
    finish(stale);
    await expect(refresh).resolves.toEqual(makeSnapshot());
    expect(fake.callServerToolMock).toHaveBeenCalledTimes(2);
    expect(onSnapshot).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('publishes metadata enriched without a heartbeat', async () => {
    const fake = createFakeApp();
    const transport = new McpAppTransport({ app: fake.app });
    const onSnapshot = vi.fn();
    const enriched = makeSnapshot([
      makeSession({ branch: 'main', repoRoot: '/repo' }),
    ]);
    fake.callServerToolMock
      .mockResolvedValueOnce({ structuredContent: makeSnapshot() })
      .mockResolvedValue({ structuredContent: enriched });
    const unsubscribe = transport.subscribe({
      onEvent: vi.fn(),
      onStatusChange: vi.fn(),
      onSnapshot,
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(onSnapshot).toHaveBeenCalledTimes(2);
    expect(onSnapshot).toHaveBeenLastCalledWith(enriched);
    unsubscribe();
  });

  it('gives CLI tools time to finish without progress notifications', async () => {
    const fake = createFakeApp();
    const transport = new McpAppTransport({ app: fake.app });
    const { signal } = new AbortController();
    fake.callServerToolMock
      .mockResolvedValueOnce({
        structuredContent: { ok: true, sessionId: 'sess-1', repliedAt: NOW },
      })
      .mockResolvedValueOnce({
        structuredContent: {
          ok: true,
          parentSessionId: 'sess-1',
          childSession: makeSession({ id: 'child' }),
          summary: 'Done',
        },
      });
    await transport.postSessionReply('sess-1', { message: 'go' }, signal);
    await transport.handoffSession('sess-1', {}, signal);
    for (const [, options] of fake.callServerToolMock.mock.calls) {
      expect(options?.signal).toBe(signal);
      expect(options?.timeout).toBeGreaterThan(120_000);
    }
  });

  it.each(['mission-control', 'review-inbox'] as const)(
    'keeps the input session until the %s result arrives',
    async (view) => {
      const fake = createFakeApp();
      const transport = new McpAppTransport({ app: fake.app });
      const onNavigate = vi.fn();
      const initial = makeSnapshot();
      fake.callServerToolMock.mockResolvedValue({ structuredContent: initial });
      const unsubscribe = transport.subscribe({
        onEvent: vi.fn(),
        onStatusChange: vi.fn(),
        onNavigate,
      });
      fake.app.ontoolinput?.({ arguments: { sessionId: 'target' } });
      await vi.advanceTimersByTimeAsync(0);
      const target = makeSession({ id: 'target', dirtyFiles: ['app.ts'] });
      fake.app.ontoolresult?.({
        content: [],
        structuredContent: {
          ...makeSnapshot([...initial.sessions, target]),
          view,
        },
      });
      expect(onNavigate).toHaveBeenLastCalledWith({
        view,
        sessionId: 'target',
      });
      unsubscribe();
    },
  );

  it('ignores bootstrap state overtaken by an approval or launch', async () => {
    const fake = createFakeApp();
    const transport = new McpAppTransport({ app: fake.app });
    const onSnapshot = vi.fn();
    const initial = makeSnapshot([makeSession()], [makeApproval()]);
    fake.callServerToolMock.mockResolvedValue({ structuredContent: initial });
    const unsubscribe = transport.subscribe({
      onEvent: vi.fn(),
      onStatusChange: vi.fn(),
      onSnapshot,
    });
    fake.app.ontoolinput?.({ arguments: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(onSnapshot).toHaveBeenCalledTimes(1);
    fake.callServerToolMock.mockResolvedValueOnce({
      structuredContent: {
        ok: true,
        approval: makeApproval({ status: 'approved' }),
      },
    });
    await transport.decideApproval(makeApproval().id, { decision: 'allow' });
    fake.app.ontoolresult?.({ content: [], structuredContent: initial });
    expect(onSnapshot).toHaveBeenCalledTimes(1);
    fake.app.ontoolinput?.({ arguments: {} });
    fake.callServerToolMock.mockResolvedValueOnce({
      structuredContent: { ok: true, session: makeSession({ id: 'new' }) },
    });
    await transport.createSession({ cwd: '/repo', prompt: 'go' });
    fake.app.ontoolresult?.({ content: [], structuredContent: initial });
    expect(onSnapshot).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('reapplies a missing input target when the result supplies its session', async () => {
    const fake = createFakeApp();
    const transport = new McpAppTransport({ app: fake.app });
    const onNavigate = vi.fn();
    fake.callServerToolMock.mockResolvedValue({
      structuredContent: makeSnapshot(),
    });
    const unsubscribe = transport.subscribe({
      onEvent: vi.fn(),
      onStatusChange: vi.fn(),
      onNavigate,
    });
    const hint = { view: 'mission-control', sessionId: 'target' };
    fake.app.ontoolinput?.({ arguments: hint });
    await vi.advanceTimersByTimeAsync(0);
    onNavigate.mockClear();
    fake.app.ontoolresult?.({
      content: [],
      structuredContent: makeSnapshot([makeSession({ id: 'target' })]),
    });
    expect(onNavigate).toHaveBeenCalledWith(hint);
    unsubscribe();
  });

  it.each([
    { fullFirst: false, resultOnly: false, manual: false },
    { fullFirst: true, resultOnly: false, manual: false },
    { fullFirst: false, resultOnly: true, manual: false },
    { fullFirst: false, resultOnly: false, manual: true },
  ])(
    'reconciles a partial host snapshot %j',
    async ({ fullFirst, resultOnly, manual }) => {
      const fake = createFakeApp();
      const { doc, setHidden } = createFakeDocument(true);
      const transport = new McpAppTransport({
        app: fake.app,
        documentRef: doc,
      });
      const a = makeSession({ id: 'a' });
      const b = makeSession({ id: 'b' });
      const hint = { view: 'mission-control', sessionId: 'b' };
      const full = { structuredContent: makeSnapshot([a, b]) };
      fake.callServerToolMock.mockResolvedValue(full);
      dashboardStore.getState().reset();
      setDashboardTransport(transport);
      const connection = renderHook(() => {
        useDaemonConnection();
      });
      const poll = async () => {
        await act(async () => {
          setHidden(false);
          await flushMicrotasks();
          setHidden(true);
        });
      };
      try {
        await flushMicrotasks();
        fake.app.ontoolinput?.({ arguments: resultOnly ? {} : hint });
        if (fullFirst) {
          await poll();
        }
        fake.app.ontoolresult?.({
          content: [],
          structuredContent: {
            ...makeSnapshot([a]),
            ...(resultOnly ? hint : {}),
          },
        });
        if (manual) {
          dashboardStore.getState().selectSession('a');
        }
        await poll();
        expect(dashboardStore.getState().sessions.b).toEqual(b);
        expect(dashboardStore.getState().selectedSessionId).toBe(
          manual ? 'a' : 'b',
        );
      } finally {
        connection.unmount();
        resetDashboardTransport();
        dashboardStore.getState().reset();
      }
    },
  );

  it('respects a manual choice during initial polling', async () => {
    const fake = createFakeApp();
    const { doc, setHidden } = createFakeDocument(false);
    const transport = new McpAppTransport({ app: fake.app, documentRef: doc });
    const a = makeSession({ id: 'a' });
    const b = makeSession({ id: 'b' });
    fake.callServerToolMock.mockResolvedValue({
      structuredContent: makeSnapshot([a]),
    });
    dashboardStore.getState().reset();
    setDashboardTransport(transport);
    const connection = renderHook(() => {
      useDaemonConnection();
    });
    try {
      fake.app.ontoolinput?.({ arguments: { sessionId: 'b' } });
      await vi.advanceTimersByTimeAsync(0);
      setHidden(true);
      dashboardStore.getState().selectSession('a');
      fake.app.ontoolresult?.({
        content: [],
        structuredContent: makeSnapshot([a, b]),
      });
      expect(dashboardStore.getState().selectedSessionId).toBe('a');
    } finally {
      connection.unmount();
      resetDashboardTransport();
      dashboardStore.getState().reset();
    }
  });

  it('registers host handlers before connect and applies initial + live theme', async () => {
    const fake = createFakeApp();
    fake.setHostContext({
      theme: 'light',
      styles: {
        variables: {
          '--color-background-primary': '#ffffff',
        } as unknown as NonNullable<
          NonNullable<ReturnType<McpAppLike['getHostContext']>>['styles']
        >['variables'],
      },
    });
    fake.setHostCapabilities({
      serverTools: {},
      openLinks: {},
    });

    const applyTheme = vi.fn();
    const applyStyles = vi.fn();
    const transport = new McpAppTransport({
      app: fake.app,
      applyTheme,
      applyStyles,
    });

    expect(fake.app.ontoolinput).toBeTypeOf('function');
    expect(fake.app.ontoolresult).toBeTypeOf('function');
    expect(fake.app.ontoolcancelled).toBeTypeOf('function');
    expect(fake.app.onhostcontextchanged).toBeTypeOf('function');
    expect(fake.callOrder).toEqual([]);

    await Promise.all([transport.connect(), transport.connect()]);
    expect(fake.connectMock).toHaveBeenCalledTimes(1);
    expect(applyTheme).toHaveBeenCalledWith('light');
    expect(applyStyles).toHaveBeenCalledWith({
      '--color-background-primary': '#ffffff',
    });

    expect(transport.getHostCapabilities()).toEqual({
      serverTools: true,
      message: false,
      updateModelContext: false,
      openLinks: true,
    });

    fake.app.onhostcontextchanged?.({
      theme: 'dark',
      styles: {
        variables: {
          '--color-background-primary': '#09090b',
        } as unknown as NonNullable<
          NonNullable<ReturnType<McpAppLike['getHostContext']>>['styles']
        >['variables'],
      },
    });
    expect(applyTheme).toHaveBeenLastCalledWith('dark');
    expect(applyStyles).toHaveBeenLastCalledWith({
      '--color-background-primary': '#09090b',
    });
  });

  it('buffers initial tool input/result before subscribe and replays them', async () => {
    const fake = createFakeApp();
    const { doc } = createFakeDocument(true);
    const snapshot = makeSnapshot([makeSession({ id: 'sess-buf' })]);

    const transport = new McpAppTransport({
      app: fake.app,
      documentRef: doc,
    });

    fake.app.ontoolinput?.({
      arguments: { view: 'review-inbox', sessionId: 'sess-buf' },
    });
    fake.app.ontoolresult?.({
      structuredContent: snapshot,
      content: [],
    });

    const onEvent = vi.fn();
    const onStatusChange = vi.fn();
    const onNavigate = vi.fn();

    const unsubscribe = transport.subscribe({
      onEvent,
      onStatusChange,
      onNavigate,
    });
    await flushMicrotasks();

    expect(onEvent).toHaveBeenCalledWith({
      type: 'INIT_STATE',
      payload: snapshot,
    });
    expect(onNavigate).toHaveBeenCalledWith({
      view: 'review-inbox',
      sessionId: 'sess-buf',
    });

    unsubscribe();
  });

  it('maps all 8 DaemonApiClient methods to app_* tools and handles errors', async () => {
    const fake = createFakeApp();
    const transport = new McpAppTransport({ app: fake.app });
    const session = makeSession();
    const approval = makeApproval({ status: 'approved' });
    const callMock = fake.callServerToolMock;

    callMock
      .mockResolvedValueOnce({
        structuredContent: makeSnapshot([session]),
      })
      .mockResolvedValueOnce({
        structuredContent: {
          sessionId: session.id,
          diff: '',
          dirtyFiles: [],
          untrackedFiles: [],
        },
      })
      .mockResolvedValueOnce({
        structuredContent: { ok: true, approval },
      })
      .mockResolvedValueOnce({
        structuredContent: { ok: true, session },
      })
      .mockResolvedValueOnce({
        structuredContent: {
          ok: true,
          sessionId: session.id,
          repliedAt: NOW,
        },
      })
      .mockResolvedValueOnce({
        structuredContent: {
          ok: true,
          parentSessionId: session.id,
          childSession: makeSession({ id: 'sess-child' }),
          summary: 'Summary',
        },
      })
      .mockResolvedValueOnce({
        structuredContent: {
          ok: true,
          session: { ...session, status: 'archived' },
        },
      })
      .mockResolvedValueOnce({
        structuredContent: { ok: true, sessions: [session], approvals: [] },
      });

    await transport.getSessions();
    await transport.getSessionDiff(session.id);
    await transport.decideApproval(approval.id, { decision: 'allow' });
    await transport.createSession({ cwd: '/repo', prompt: 'hi' });
    await transport.postSessionReply(session.id, { message: 'looks good' });
    await transport.handoffSession(session.id, { prompt: 'continue' });
    await transport.archiveSession(session.id);
    await transport.seedMockData();

    expect(callMock.mock.calls.map(([params]) => params.name)).toEqual([
      'app_get_state',
      'app_get_session_diff',
      'app_decide_approval',
      'app_launch_session',
      'app_reply_session',
      'app_handoff_session',
      'app_archive_session',
      'app_seed_mock',
    ]);

    callMock.mockResolvedValueOnce({
      isError: true,
      structuredContent: {
        error: 'Session not found',
        code: 'SESSION_NOT_FOUND',
      },
    });
    await expect(transport.getSessionDiff('missing')).rejects.toMatchObject({
      name: 'DaemonApiError',
      status: 404,
      code: 'SESSION_NOT_FOUND',
    } satisfies Partial<DaemonApiError>);

    callMock.mockRejectedValueOnce({ code: -32601, message: 'Unknown method' });
    await expect(transport.seedMockData()).rejects.toMatchObject({
      name: 'DaemonApiError',
      status: 501,
      code: 'ROUTE_NOT_FOUND',
    } satisfies Partial<DaemonApiError>);
  });

  it('enforces single-flight visibility-aware polling and cleans up on unsubscribe', async () => {
    const fake = createFakeApp();
    const { doc, setHidden } = createFakeDocument(false);
    const callMock = fake.callServerToolMock;

    let resolveFirst!: (value: {
      structuredContent: GetSessionsResponse;
    }) => void;
    callMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const transport = new McpAppTransport({
      app: fake.app,
      pollIntervalMs: 1_500,
      documentRef: doc,
    });

    const onEvent = vi.fn();
    const onStatusChange = vi.fn();
    const unsubscribe = transport.subscribe({ onEvent, onStatusChange });

    await flushMicrotasks();
    expect(callMock).toHaveBeenCalledTimes(1);

    // Even if more time passes while poll #1 is pending, never overlap.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(callMock).toHaveBeenCalledTimes(1);

    // Complete poll #1 and verify poll #2 is scheduled after pollIntervalMs.
    resolveFirst({ structuredContent: makeSnapshot() });
    await flushMicrotasks();
    expect(onEvent).toHaveBeenCalledTimes(1);

    callMock.mockResolvedValue({ structuredContent: makeSnapshot() });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(callMock).toHaveBeenCalledTimes(2);

    // Hide tab: polling pauses.
    setHidden(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(callMock).toHaveBeenCalledTimes(2);

    // Show tab: immediate poll resumes.
    setHidden(false);
    await flushMicrotasks();
    expect(callMock).toHaveBeenCalledTimes(3);

    // Unsubscribe stops further polling.
    unsubscribe();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(callMock).toHaveBeenCalledTimes(3);
  });

  it('opens files via toggle-aux-pane and returns false gracefully on failures', async () => {
    const fake = createFakeApp();
    const reqMock = fake.requestMock;
    const transport = new McpAppTransport({ app: fake.app });

    reqMock.mockResolvedValueOnce({});
    await expect(transport.openFileInHost('/repo/src/app.ts')).resolves.toBe(
      true,
    );
    expect(reqMock).toHaveBeenCalledWith(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: 'file:///repo/src/app.ts' },
      },
      expect.any(Object),
    );

    reqMock.mockResolvedValueOnce({ isError: true });
    await expect(transport.openFileInHost('/repo/src/app.ts')).resolves.toBe(
      false,
    );

    reqMock.mockRejectedValueOnce({
      code: -32601,
      message: 'Method not found',
    });
    await expect(transport.openFileInHost('/repo/src/app.ts')).resolves.toBe(
      false,
    );

    await expect(transport.openFileInHost('relative/file.ts')).resolves.toBe(
      false,
    );
  });

  it('distinguishes -32601 fallback from unexpected errors in openFileInHost', async () => {
    const fake = createFakeApp();
    const { doc } = createFakeDocument(true);
    const reqMock = fake.requestMock;
    const transport = new McpAppTransport({ app: fake.app, documentRef: doc });
    const onError = vi.fn();
    const unsubscribe = transport.subscribe({
      onEvent: vi.fn(),
      onStatusChange: vi.fn(),
      onError,
    });
    await flushMicrotasks();

    // Non--32601 error reports via onError and keeps canOpenFileInHost true.
    reqMock.mockRejectedValueOnce(new Error('Host timeout'));
    await expect(transport.openFileInHost('/repo/src/app.ts')).resolves.toBe(
      false,
    );
    expect(onError).toHaveBeenCalledWith('Host timeout');
    expect(transport.canOpenFileInHost()).toBe(true);

    // -32601 gracefully disables aux pane without spurious error banner.
    onError.mockClear();
    reqMock.mockRejectedValueOnce({
      code: -32601,
      message: 'Method not found',
    });
    await expect(transport.openFileInHost('/repo/src/app.ts')).resolves.toBe(
      false,
    );
    expect(onError).not.toHaveBeenCalled();
    expect(transport.canOpenFileInHost()).toBe(false);

    unsubscribe();
  });

  it('retries failed connect with backoff and gates polling on connected status', async () => {
    const fake = createFakeApp();
    const { doc } = createFakeDocument(false);
    fake.connectMock
      .mockRejectedValueOnce(new Error('Host unavailable'))
      .mockResolvedValueOnce(undefined);
    fake.callServerToolMock.mockResolvedValue({
      structuredContent: makeSnapshot(),
    });

    const transport = new McpAppTransport({
      app: fake.app,
      pollIntervalMs: 1_500,
      documentRef: doc,
    });
    const onError = vi.fn();
    const onStatusChange = vi.fn();
    const onSnapshot = vi.fn();

    const unsubscribe = transport.subscribe({
      onEvent: vi.fn(),
      onSnapshot,
      onStatusChange,
      onError,
    });
    await flushMicrotasks();

    expect(fake.connectMock).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('Host unavailable');
    expect(onStatusChange).toHaveBeenLastCalledWith('disconnected');
    expect(fake.callServerToolMock).not.toHaveBeenCalled();

    // Backoff retry at 1000ms connects and starts polling.
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();

    expect(fake.connectMock).toHaveBeenCalledTimes(2);
    expect(onStatusChange).toHaveBeenLastCalledWith('connected');
    expect(fake.callServerToolMock).toHaveBeenCalledTimes(1);
    expect(onSnapshot).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it('resumes polling after unsubscribe/resubscribe during an in-flight poll', async () => {
    const fake = createFakeApp();
    const { doc } = createFakeDocument(false);
    const callMock = fake.callServerToolMock;

    let resolveFirst!: (value: {
      structuredContent: GetSessionsResponse;
    }) => void;
    callMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const transport = new McpAppTransport({
      app: fake.app,
      pollIntervalMs: 1_500,
      documentRef: doc,
    });

    const unsub1 = transport.subscribe({
      onEvent: vi.fn(),
      onSnapshot: vi.fn(),
      onStatusChange: vi.fn(),
    });
    await flushMicrotasks();
    expect(callMock).toHaveBeenCalledTimes(1);

    // Resubscribe while poll #1 is still in flight.
    unsub1();
    const onSnapshot2 = vi.fn();
    const unsub2 = transport.subscribe({
      onEvent: vi.fn(),
      onSnapshot: onSnapshot2,
      onStatusChange: vi.fn(),
    });
    await flushMicrotasks();
    expect(callMock).toHaveBeenCalledTimes(1);

    // Resolve poll #1: new subscriber immediately triggers a fresh poll.
    callMock.mockResolvedValue({ structuredContent: makeSnapshot() });
    resolveFirst({ structuredContent: makeSnapshot() });
    await flushMicrotasks();

    expect(callMock).toHaveBeenCalledTimes(2);
    expect(onSnapshot2).toHaveBeenCalledTimes(1);

    unsub2();
  });

  it('deduplicates unchanged snapshots and continues polling after poll errors', async () => {
    const fake = createFakeApp();
    const { doc } = createFakeDocument(false);
    const snapshot = makeSnapshot();
    const callMock = fake.callServerToolMock;

    callMock
      .mockResolvedValueOnce({ structuredContent: snapshot })
      .mockResolvedValueOnce({ structuredContent: snapshot })
      .mockRejectedValueOnce(new Error('Transient network error'))
      .mockResolvedValueOnce({
        structuredContent: makeSnapshot([
          makeSession({ updatedAt: NOW + 1_000 }),
        ]),
      });

    const transport = new McpAppTransport({
      app: fake.app,
      pollIntervalMs: 1_500,
      documentRef: doc,
    });
    const onSnapshot = vi.fn();
    const onError = vi.fn();

    const unsubscribe = transport.subscribe({
      onEvent: vi.fn(),
      onSnapshot,
      onStatusChange: vi.fn(),
      onError,
    });
    await flushMicrotasks();
    expect(onSnapshot).toHaveBeenCalledTimes(1);

    // Unchanged snapshot is deduplicated.
    await vi.advanceTimersByTimeAsync(1_500);
    await flushMicrotasks();
    expect(onSnapshot).toHaveBeenCalledTimes(1);

    // Poll error surfaces via onError and does not stop polling.
    await vi.advanceTimersByTimeAsync(1_500);
    await flushMicrotasks();
    expect(onError).toHaveBeenCalledWith('Transient network error');

    // Subsequent changed snapshot is emitted.
    await vi.advanceTimersByTimeAsync(1_500);
    await flushMicrotasks();
    expect(onSnapshot).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it('maps invalid structuredContent to DaemonApiError 502 and reports ontoolresult isError', async () => {
    const fake = createFakeApp();
    const { doc } = createFakeDocument(true);
    const transport = new McpAppTransport({ app: fake.app, documentRef: doc });

    fake.callServerToolMock.mockResolvedValueOnce({
      structuredContent: { invalid: true },
    });
    await expect(transport.getSessions()).rejects.toMatchObject({
      name: 'DaemonApiError',
      status: 502,
      code: 'INVALID_RESPONSE',
    } satisfies Partial<DaemonApiError>);

    const onError = vi.fn();
    const unsubscribe = transport.subscribe({
      onEvent: vi.fn(),
      onStatusChange: vi.fn(),
      onError,
    });
    await flushMicrotasks();

    fake.app.ontoolresult?.({
      isError: true,
      structuredContent: { error: 'Tool crashed' },
      content: [],
    });
    expect(onError).toHaveBeenCalledWith('Tool crashed');

    unsubscribe();
  });
});
