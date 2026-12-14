import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDashboardStore } from './dashboard-store.js';
import {
  getPendingApprovals,
  selectDashboardCounts,
  selectOrderedApprovals,
  selectOrderedSessions,
  selectOtherSessionsDirtyFileKeys,
  selectPendingApprovalCount,
  selectPendingApprovals,
  selectRecentDirectories,
  selectReviewSessionCount,
  selectReviewSessions,
  selectSessionCount,
} from './selectors.js';

function makeSession(
  id: string,
  overrides: Partial<SessionState> = {},
): SessionState {
  return {
    id,
    title: `Session ${id}`,
    cwd: `/workspace/${id}`,
    isWorktree: false,
    status: 'running',
    currentAction: 'Editing files',
    contextUsagePct: 25,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeApproval(
  id: string,
  overrides: Partial<ApprovalRequest> = {},
): ApprovalRequest {
  return {
    id,
    sessionId: 'sess-1',
    cwd: '/workspace/sess-1',
    toolName: 'run_command',
    toolInput: { command: 'pnpm test' },
    status: 'pending',
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

const APPROVAL_1 = '11111111-1111-4111-8111-111111111111';
const APPROVAL_2 = '22222222-2222-4222-8222-222222222222';

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('dashboardStore', () => {
  it('hydrates INIT_STATE atomically and reconciles selectedSessionId', () => {
    const store = createDashboardStore();
    store.getState().setLastError('Previous error');
    store.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: {
        sessions: [makeSession('sess-1'), makeSession('sess-stale')],
        approvals: [makeApproval(APPROVAL_1)],
      },
    });

    store.getState().selectSession('sess-stale', 'diff');
    expect(store.getState().selectedSessionId).toBe('sess-stale');
    expect(store.getState().inspectorTab).toBe('diff');
    expect(store.getState().hasHydrated).toBe(true);
    expect(store.getState().lastError).toBeNull();

    // New INIT_STATE removes sess-stale but keeps sess-1
    store.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: {
        sessions: [makeSession('sess-1')],
        approvals: [],
      },
    });

    expect(store.getState().selectedSessionId).toBeNull();
    expect(Object.keys(store.getState().sessions)).toEqual(['sess-1']);
    expect(Object.keys(store.getState().approvals)).toEqual([]);

    // Valid selectedSessionId is preserved across INIT_STATE
    store.getState().selectSession('sess-1');
    store.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: {
        sessions: [makeSession('sess-1', { status: 'done' })],
        approvals: [],
      },
    });
    expect(store.getState().selectedSessionId).toBe('sess-1');
    expect(store.getState().sessions['sess-1']?.status).toBe('done');
  });

  it('applies SESSION_UPSERT immutably', () => {
    const store = createDashboardStore();
    const initialSessions = store.getState().sessions;

    store.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: makeSession('sess-a', { status: 'running' }),
    });

    const afterInsert = store.getState().sessions;
    expect(afterInsert).not.toBe(initialSessions);
    expect(afterInsert['sess-a']?.status).toBe('running');

    store.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: makeSession('sess-a', { status: 'blocked' }),
    });

    const afterUpdate = store.getState().sessions;
    expect(afterUpdate).not.toBe(afterInsert);
    expect(afterUpdate['sess-a']?.status).toBe('blocked');
  });

  it('tracks APPROVAL_CREATED and APPROVAL_RESOLVED lifecycle', () => {
    const store = createDashboardStore();

    store.getState().applyWsEvent({
      type: 'APPROVAL_CREATED',
      payload: makeApproval(APPROVAL_1, { status: 'pending' }),
    });
    store.getState().applyWsEvent({
      type: 'APPROVAL_CREATED',
      payload: makeApproval(APPROVAL_2, {
        status: 'pending',
        createdAt: 1_700_000_001_000,
      }),
    });

    expect(
      selectPendingApprovals(store.getState().approvals).map((a) => a.id),
    ).toEqual([APPROVAL_1, APPROVAL_2]);

    store.getState().applyWsEvent({
      type: 'APPROVAL_RESOLVED',
      payload: makeApproval(APPROVAL_1, {
        status: 'approved',
        reason: 'Approved by operator',
      }),
    });

    expect(
      selectPendingApprovals(store.getState().approvals).map((a) => a.id),
    ).toEqual([APPROVAL_2]);
    expect(store.getState().approvals[APPROVAL_1]?.status).toBe('approved');
    expect(store.getState().approvals[APPROVAL_1]?.reason).toBe(
      'Approved by operator',
    );
  });

  it('handles UI actions and reset cleanly', () => {
    const store = createDashboardStore();
    store.getState().setActiveView('review-inbox');
    store.getState().selectSession('sess-1', 'reply');
    store.getState().setNewSessionModalOpen(true);

    expect(store.getState().activeView).toBe('review-inbox');
    expect(store.getState().selectedSessionId).toBe('sess-1');
    expect(store.getState().inspectorTab).toBe('reply');
    expect(store.getState().isNewSessionModalOpen).toBe(true);

    // Omitting tab preserves the current inspectorTab.
    store.getState().selectSession('sess-2');
    expect(store.getState().selectedSessionId).toBe('sess-2');
    expect(store.getState().inspectorTab).toBe('reply');

    store.getState().selectSession(null);
    expect(store.getState().selectedSessionId).toBeNull();

    store.getState().reset();
    expect(store.getState().activeView).toBe('mission-control');
    expect(store.getState().isNewSessionModalOpen).toBe(false);
    expect(store.getState().hasHydrated).toBe(false);
  });

  it('preserves activityBySessionId references on no-op heartbeats and re-hydration', () => {
    const store = createDashboardStore();
    const initialSession = makeSession('sess-1', {
      status: 'running',
      currentAction: 'Running tests',
      contextUsagePct: 25,
      updatedAt: 1_700_000_000_000,
    });

    store.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: initialSession,
    });
    const activityMapAfterInsert = store.getState().activityBySessionId;
    const sessionLogAfterInsert = activityMapAfterInsert['sess-1'];
    expect(sessionLogAfterInsert).toHaveLength(1);

    // No-op heartbeat (updatedAt & contextUsagePct change, status/action same)
    store.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: makeSession('sess-1', {
        status: 'running',
        currentAction: 'Running tests',
        contextUsagePct: 45,
        updatedAt: 1_700_000_005_000,
      }),
    });
    expect(store.getState().activityBySessionId).toBe(activityMapAfterInsert);
    expect(store.getState().activityBySessionId['sess-1']).toBe(
      sessionLogAfterInsert,
    );

    // Re-hydration with unchanged status/action preserves activityBySessionId.
    store.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: {
        sessions: [
          makeSession('sess-1', {
            status: 'running',
            currentAction: 'Running tests',
            contextUsagePct: 50,
            updatedAt: 1_700_000_010_000,
          }),
        ],
        approvals: [],
      },
    });
    expect(store.getState().activityBySessionId).toBe(activityMapAfterInsert);

    // Changed currentAction updates both map and session log
    store.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: makeSession('sess-1', {
        status: 'running',
        currentAction: 'Building package',
        updatedAt: 1_700_000_015_000,
      }),
    });
    expect(store.getState().activityBySessionId).not.toBe(
      activityMapAfterInsert,
    );
    expect(store.getState().activityBySessionId['sess-1']).not.toBe(
      sessionLogAfterInsert,
    );
    expect(store.getState().activityBySessionId['sess-1']).toHaveLength(2);
  });

  it('discards stale refreshSnapshot when WS events intervene', async () => {
    const store = createDashboardStore();
    const initial = makeSession('sess-1', {
      status: 'running',
      updatedAt: 1_700_000_000_000,
    });
    store.getState().hydrateSnapshot({ sessions: [initial], approvals: [] });

    // 1. SESSION_UPSERT arrives while fetchSessions is in flight.
    const d1 = createDeferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(d1.promise);
    const p1 = store.getState().refreshSnapshot();

    const newer = makeSession('sess-1', {
      status: 'done',
      updatedAt: 1_700_000_005_000,
    });
    store.getState().applyWsEvent({ type: 'SESSION_UPSERT', payload: newer });
    d1.resolve(jsonResponse({ sessions: [initial], approvals: [] }));
    await p1;
    expect(store.getState().sessions['sess-1']?.status).toBe('done');

    // 2. APPROVAL_CREATED/RESOLVED during decideApproval 409 refresh.
    const pending = makeApproval(APPROVAL_1, { status: 'pending' });
    store.getState().applyWsEvent({
      type: 'APPROVAL_CREATED',
      payload: pending,
    });
    const d2 = createDeferred<Response>();
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({ error: 'Conflict', code: 'CONFLICT' }, 409),
      )
      .mockReturnValueOnce(d2.promise);

    const p2 = store
      .getState()
      .decideApproval(APPROVAL_1, { decision: 'allow' });
    await vi.waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    });

    store.getState().applyWsEvent({
      type: 'APPROVAL_RESOLVED',
      payload: makeApproval(APPROVAL_1, { status: 'approved' }),
    });
    d2.resolve(jsonResponse({ sessions: [newer], approvals: [pending] }));
    await p2;
    expect(store.getState().approvals[APPROVAL_1]?.status).toBe('approved');

    // 3. INIT_STATE arrives while fetchSessions is in flight.
    const d3 = createDeferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(d3.promise);
    const p3 = store.getState().refreshSnapshot();
    const fresh = makeSession('sess-2', { status: 'idle' });
    store.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [fresh], approvals: [] },
    });
    d3.resolve(jsonResponse({ sessions: [initial], approvals: [] }));
    await p3;
    expect(Object.keys(store.getState().sessions)).toEqual(['sess-2']);
  });

  it('discards older refreshSnapshot on overlap or reset, preserves error', async () => {
    const store = createDashboardStore();
    const s1 = makeSession('sess-1', { status: 'running' });
    const s2 = makeSession('sess-2', { status: 'done' });
    const d1 = createDeferred<Response>();
    const d2 = createDeferred<Response>();
    vi.spyOn(globalThis, 'fetch')
      .mockReturnValueOnce(d1.promise)
      .mockReturnValueOnce(d2.promise);

    const p1 = store.getState().refreshSnapshot();
    const p2 = store.getState().refreshSnapshot();
    d2.resolve(jsonResponse({ sessions: [s2], approvals: [] }));
    await p2;
    d1.resolve(jsonResponse({ sessions: [s1], approvals: [] }));
    await p1;
    expect(Object.keys(store.getState().sessions)).toEqual(['sess-2']);

    // reset() discards in-flight refreshSnapshot.
    const d3 = createDeferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(d3.promise);
    const p3 = store.getState().refreshSnapshot();
    store.getState().reset();
    d3.resolve(jsonResponse({ sessions: [s1], approvals: [] }));
    await p3;
    expect(store.getState().hasHydrated).toBe(false);
    expect(store.getState().sessions).toEqual({});

    // Normal refreshSnapshot preserves unrelated lastError and ignores
    // regressive WS events that do not mutate state.
    store.getState().hydrateSnapshot({ sessions: [s2], approvals: [] });
    store.getState().setLastError('Unrelated warning');
    const d4 = createDeferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(d4.promise);
    const p4 = store.getState().refreshSnapshot();
    store.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: makeSession('sess-2', {
        status: 'blocked',
        updatedAt: s2.updatedAt - 1_000,
      }),
    });
    d4.resolve(jsonResponse({ sessions: [s1], approvals: [] }));
    await p4;
    expect(Object.keys(store.getState().sessions)).toEqual(['sess-1']);
    expect(store.getState().lastError).toBe('Unrelated warning');
  });

  it('guards SESSION_UPSERT against out-of-order updatedAt', async () => {
    const store = createDashboardStore();
    const base = makeSession('sess-1', {
      status: 'running',
      updatedAt: 1_700_000_010_000,
    });
    store.getState().applyWsEvent({ type: 'SESSION_UPSERT', payload: base });
    const sessionsRef = store.getState().sessions;
    const activityBefore = store.getState().activityBySessionId['sess-1'];

    // Strict older timestamp is ignored.
    store.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: makeSession('sess-1', {
        status: 'idle',
        updatedAt: base.updatedAt - 1,
      }),
    });
    expect(store.getState().sessions).toBe(sessionsRef);
    expect(store.getState().activityBySessionId['sess-1']).toBe(activityBefore);

    // Equal timestamp is applied.
    store.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: makeSession('sess-1', {
        status: 'blocked',
        updatedAt: base.updatedAt,
      }),
    });
    expect(store.getState().sessions['sess-1']?.status).toBe('blocked');

    // Newer timestamp after archiveSession HTTP success is applied; stale
    // heartbeat before archived updatedAt is ignored.
    const archived = makeSession('sess-1', {
      status: 'archived',
      updatedAt: base.updatedAt + 5_000,
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ ok: true, session: archived }),
    );
    await store.getState().archiveSession('sess-1');
    expect(store.getState().sessions['sess-1']?.status).toBe('archived');

    store.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: makeSession('sess-1', {
        status: 'running',
        updatedAt: base.updatedAt + 1_000,
      }),
    });
    expect(store.getState().sessions['sess-1']?.status).toBe('archived');
  });

  it('guards APPROVAL_CREATED against resolved approvals', async () => {
    const store = createDashboardStore();
    const statuses = ['approved', 'rejected', 'timeout'] as const;

    for (const status of statuses) {
      store.getState().reset();
      const resolved = makeApproval(APPROVAL_1, {
        status,
        reason: `Reason: ${status}`,
      });
      store.getState().applyWsEvent({
        type: 'APPROVAL_RESOLVED',
        payload: resolved,
      });
      const approvalsRef = store.getState().approvals;

      store.getState().applyWsEvent({
        type: 'APPROVAL_CREATED',
        payload: makeApproval(APPROVAL_1, { status: 'pending' }),
      });

      expect(store.getState().approvals).toBe(approvalsRef);
      expect(store.getState().approvals[APPROVAL_1]?.status).toBe(status);
      expect(store.getState().approvals[APPROVAL_1]?.reason).toBe(
        `Reason: ${status}`,
      );
    }

    // Also guard after decideApproval HTTP resolution.
    store.getState().reset();
    store.getState().applyWsEvent({
      type: 'APPROVAL_CREATED',
      payload: makeApproval(APPROVAL_2, { status: 'pending' }),
    });
    const resolvedHttp = makeApproval(APPROVAL_2, {
      status: 'approved',
      reason: 'HTTP approved',
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ ok: true, approval: resolvedHttp }),
    );
    await store.getState().decideApproval(APPROVAL_2, { decision: 'allow' });

    store.getState().applyWsEvent({
      type: 'APPROVAL_CREATED',
      payload: makeApproval(APPROVAL_2, { status: 'pending' }),
    });
    expect(store.getState().approvals[APPROVAL_2]?.status).toBe('approved');
    expect(store.getState().approvals[APPROVAL_2]?.reason).toBe(
      'HTTP approved',
    );
  });

  it('prunes orphaned activity and reconciles handoffSessionId on hydration', async () => {
    const store = createDashboardStore();
    const keep = makeSession('sess-keep', { status: 'running' });
    const drop = makeSession('sess-drop', { status: 'running' });

    store.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [keep, drop], approvals: [] },
    });
    store.getState().recordQuickReply('sess-keep', 'Keep reply', 1_000);
    store.getState().recordQuickReply('sess-drop', 'Drop reply', 2_000);
    store.getState().openHandoff('sess-drop');

    // INIT_STATE removes sess-drop: activity pruned and handoff cleared.
    store.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: {
        sessions: [makeSession('sess-keep', { status: 'done' })],
        approvals: [],
      },
    });
    expect(store.getState().activityBySessionId['sess-drop']).toBeUndefined();
    expect(
      store
        .getState()
        .activityBySessionId['sess-keep']?.some(
          (entry) => entry.message === 'Keep reply',
        ),
    ).toBe(true);
    expect(store.getState().handoffSessionId).toBeNull();

    // Preserves handoffSessionId when session remains and prunes on refresh.
    store.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: makeSession('sess-temp', { status: 'running' }),
    });
    store.getState().openHandoff('sess-keep');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ sessions: [keep], approvals: [] }),
    );
    await store.getState().refreshSnapshot();

    expect(store.getState().handoffSessionId).toBe('sess-keep');
    expect(store.getState().activityBySessionId['sess-temp']).toBeUndefined();
    expect(store.getState().activityBySessionId['sess-keep']).toBeDefined();
  });
});

describe('dashboard selectors', () => {
  it('computes Running, Blocked, and Review counts excluding archived', () => {
    const sessions: Record<string, SessionState> = {
      s1: makeSession('s1', { status: 'running', dirtyFiles: ['a.ts'] }),
      s2: makeSession('s2', { status: 'blocked', dirtyFiles: [] }),
      s3: makeSession('s3', { status: 'done', dirtyFiles: ['b.ts', 'c.ts'] }),
      s4: makeSession('s4', { status: 'archived', dirtyFiles: ['d.ts'] }),
    };

    expect(selectDashboardCounts(sessions)).toEqual({
      running: 1,
      blocked: 1,
      review: 2,
    });
    expect(selectReviewSessions(sessions).map((s) => s.id)).toEqual([
      's1',
      's3',
    ]);
  });

  it('orders sessions and approvals deterministically', () => {
    const sessions: Record<string, SessionState> = {
      b: makeSession('b', { updatedAt: 100 }),
      a: makeSession('a', { updatedAt: 100 }),
      c: makeSession('c', { updatedAt: 200 }),
    };
    expect(selectOrderedSessions(sessions).map((s) => s.id)).toEqual([
      'c',
      'a',
      'b',
    ]);

    const approvals: Record<string, ApprovalRequest> = {
      [APPROVAL_2]: makeApproval(APPROVAL_2, { createdAt: 100 }),
      [APPROVAL_1]: makeApproval(APPROVAL_1, { createdAt: 100 }),
    };
    expect(selectOrderedApprovals(approvals).map((a) => a.id)).toEqual([
      APPROVAL_1,
      APPROVAL_2,
    ]);
    expect(selectPendingApprovals(approvals).map((a) => a.id)).toEqual([
      APPROVAL_1,
      APPROVAL_2,
    ]);
    expect(
      getPendingApprovals(Object.values(approvals)).map((a) => a.id),
    ).toEqual([APPROVAL_1, APPROVAL_2]);
  });

  it('computes scalar counts without sorting', () => {
    const sessions: Record<string, SessionState> = {
      s1: makeSession('s1', { status: 'running', dirtyFiles: ['a.ts'] }),
      s2: makeSession('s2', { status: 'idle', dirtyFiles: [] }),
      s3: makeSession('s3', { status: 'archived', dirtyFiles: ['b.ts'] }),
    };
    const approvals: Record<string, ApprovalRequest> = {
      [APPROVAL_1]: makeApproval(APPROVAL_1, { status: 'pending' }),
      [APPROVAL_2]: makeApproval(APPROVAL_2, { status: 'approved' }),
    };

    expect(selectSessionCount(sessions)).toBe(3);
    expect(selectReviewSessionCount(sessions)).toBe(1);
    expect(selectPendingApprovalCount(approvals)).toBe(1);
  });

  it('selectRecentDirectories dedupes, sorts, trims, and caps at limit', () => {
    const sessions: Record<string, SessionState> = {
      s1: makeSession('s1', {
        cwd: ' /workspace/b/wt-1 ',
        repoRoot: '/workspace/b',
      }),
      s2: makeSession('s2', {
        cwd: '/workspace/a',
        repoRoot: '  ',
      }),
      s3: makeSession('s3', {
        cwd: '/workspace/c',
        repoRoot: '/workspace/b',
      }),
      s4: makeSession('s4', {
        cwd: '/workspace/d',
        repoRoot: '/workspace/e',
      }),
    };

    expect(selectRecentDirectories(sessions)).toEqual([
      '/workspace/a',
      '/workspace/b',
      '/workspace/b/wt-1',
      '/workspace/c',
      '/workspace/d',
    ]);
    expect(selectRecentDirectories(sessions, 2)).toEqual([
      '/workspace/a',
      '/workspace/b',
    ]);
    expect(selectRecentDirectories(sessions, 0)).toEqual([]);
  });

  it('selectOtherSessionsDirtyFileKeys excludes self and archived peers', () => {
    const sessions: Record<string, SessionState> = {
      s1: makeSession('s1', {
        cwd: '/repos/app',
        repoRoot: '/repos/app',
        dirtyFiles: ['src/self.ts'],
      }),
      s2: makeSession('s2', {
        cwd: '/repos/app/wt-2',
        repoRoot: '/repos/app',
        dirtyFiles: ['src/shared.ts', '   ', 'src/z.ts'],
      }),
      s3: makeSession('s3', {
        status: 'archived',
        cwd: '/repos/app',
        repoRoot: '/repos/app',
        dirtyFiles: ['src/archived.ts'],
      }),
    };

    expect(selectOtherSessionsDirtyFileKeys(sessions, 's1')).toEqual([
      '/repos/app/src/shared.ts',
      '/repos/app/src/z.ts',
    ]);
  });

  it('tracks replyRevisionBySessionId per session and prunes/resets it', () => {
    const store = createDashboardStore();
    const s1 = makeSession('sess-1');
    const s2 = makeSession('sess-2');

    store.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [s1, s2], approvals: [] },
    });

    expect(store.getState().replyRevisionBySessionId).toEqual({});

    store.getState().recordQuickReply('sess-1', 'first', 1_700_000_001_000);
    store.getState().recordQuickReply('sess-1', 'second', 1_700_000_002_000);
    store.getState().recordQuickReply('sess-2', 'other', 1_700_000_003_000);

    expect(store.getState().replyRevisionBySessionId).toEqual({
      'sess-1': 2,
      'sess-2': 1,
    });

    // INIT_STATE prunes sessions no longer in snapshot
    store.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [s2], approvals: [] },
    });
    expect(store.getState().replyRevisionBySessionId).toEqual({
      'sess-2': 1,
    });

    store.getState().reset();
    expect(store.getState().replyRevisionBySessionId).toEqual({});
  });
});
