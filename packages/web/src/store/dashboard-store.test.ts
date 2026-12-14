import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { describe, expect, it } from 'vitest';
import { createDashboardStore } from './dashboard-store.js';
import {
  getPendingApprovals,
  selectDashboardCounts,
  selectOrderedApprovals,
  selectOrderedSessions,
  selectPendingApprovals,
  selectReviewSessions,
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
});
