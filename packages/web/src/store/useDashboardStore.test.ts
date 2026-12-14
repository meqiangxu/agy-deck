import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from './useDashboardStore.js';

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: 's1',
    title: 'Session One',
    cwd: '/workspace/repo',
    isWorktree: false,
    status: 'running',
    currentAction: 'Running',
    contextUsagePct: 20,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 1000,
    ...overrides,
  };
}

function makeApproval(
  overrides: Partial<ApprovalRequest> = {},
): ApprovalRequest {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    sessionId: 's1',
    cwd: '/workspace/repo',
    toolName: 'Bash',
    toolInput: { command: 'pnpm test' },
    status: 'pending',
    createdAt: 1000,
    ...overrides,
  };
}

describe('useDashboardStore', () => {
  beforeEach(() => {
    useDashboardStore.getState().reset();
    useDashboardStore.getState().setConnectionStatus('connected');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('records approval error on 500 and preserves pending state', async () => {
    const approval = makeApproval();
    useDashboardStore.getState().applyWsEvent({
      type: 'APPROVAL_CREATED',
      payload: approval,
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ error: 'Internal error', code: 'INTERNAL' }),
        {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    await useDashboardStore
      .getState()
      .decideApproval(approval.id, { decision: 'allow' });

    const state = useDashboardStore.getState();
    expect(state.submittingApprovalIds[approval.id]).toBeUndefined();
    expect(state.approvalErrors[approval.id]).toBe('Internal error');
  });

  it('refreshes snapshot on 404/409 while preserving concurrent errors', async () => {
    const a1 = makeApproval({ id: '00000000-0000-4000-8000-000000000001' });
    const a2 = makeApproval({ id: '00000000-0000-4000-8000-000000000002' });

    useDashboardStore.setState({
      approvalsById: { [a1.id]: a1, [a2.id]: a2 },
      approvalErrors: { [a2.id]: 'Transient error' },
    });

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: 'Already resolved', code: 'CONFLICT' }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sessions: [],
            approvals: [{ ...a1, status: 'approved' }, a2],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    await useDashboardStore
      .getState()
      .decideApproval(a1.id, { decision: 'allow' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const state = useDashboardStore.getState();
    expect(state.approvalsById[a1.id]?.status).toBe('approved');
    expect(state.approvalErrors[a1.id]).toBeUndefined();
    expect(state.approvalErrors[a2.id]).toBe('Transient error');
  });

  it('records archiveError on failure and clears it on SESSION_UPSERT', async () => {
    const session = makeSession();
    useDashboardStore.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: session,
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Archive failed' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await useDashboardStore.getState().archiveSession(session.id);
    expect(useDashboardStore.getState().archiveErrors[session.id]).toBe(
      'Archive failed',
    );
    expect(
      useDashboardStore.getState().archivingSessionIds[session.id],
    ).toBeUndefined();

    useDashboardStore.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: { ...session, status: 'archived' },
    });
    expect(
      useDashboardStore.getState().archiveErrors[session.id],
    ).toBeUndefined();
  });
});
