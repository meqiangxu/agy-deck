import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { describe, expect, it } from 'vitest';
import { createDashboardStore } from './dashboard-store.js';
import {
  selectDashboardCounts,
  selectOrderedApprovals,
  selectOrderedSessions,
  selectPendingApprovalCount,
  selectPendingApprovals,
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
    ).toEqual([APPROVAL_2, APPROVAL_1]);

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

    store.getState().closeInspector();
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
});
