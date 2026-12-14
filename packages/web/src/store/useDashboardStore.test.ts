import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MAX_ACTIVITY_ENTRIES } from '../lib/activity-feed.js';
import { dashboardStore } from './dashboard-store.js';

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

describe('dashboardStore mission-control actions', () => {
  beforeEach(() => {
    dashboardStore.getState().reset();
    dashboardStore.getState().setConnectionStatus('connected');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('records approval error on 500 and preserves pending state', async () => {
    const approval = makeApproval();
    dashboardStore.getState().applyWsEvent({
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

    await dashboardStore
      .getState()
      .decideApproval(approval.id, { decision: 'allow' });

    const state = dashboardStore.getState();
    expect(state.submittingApprovalIds[approval.id]).toBeUndefined();
    expect(state.approvalErrors[approval.id]).toBe('Internal error');
  });

  it('refreshes snapshot on 404/409 while preserving concurrent errors', async () => {
    const a1 = makeApproval({ id: '00000000-0000-4000-8000-000000000001' });
    const a2 = makeApproval({ id: '00000000-0000-4000-8000-000000000002' });

    dashboardStore.setState({
      approvals: { [a1.id]: a1, [a2.id]: a2 },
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

    await dashboardStore
      .getState()
      .decideApproval(a1.id, { decision: 'allow' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const state = dashboardStore.getState();
    expect(state.approvals[a1.id]?.status).toBe('approved');
    expect(state.approvalErrors[a1.id]).toBeUndefined();
    expect(state.approvalErrors[a2.id]).toBe('Transient error');
  });

  it('records archiveError on failure and clears it on SESSION_UPSERT', async () => {
    const session = makeSession();
    dashboardStore.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: session,
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Archive failed' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await dashboardStore.getState().archiveSession(session.id);
    expect(dashboardStore.getState().archiveErrors[session.id]).toBe(
      'Archive failed',
    );
    expect(
      dashboardStore.getState().archivingSessionIds[session.id],
    ).toBeUndefined();

    dashboardStore.getState().applyWsEvent({
      type: 'SESSION_UPSERT',
      payload: { ...session, status: 'archived' },
    });
    expect(dashboardStore.getState().archiveErrors[session.id]).toBeUndefined();
  });

  it('ignores duplicate concurrent decideApproval and archiveSession calls', async () => {
    const approval = makeApproval();
    const session = makeSession();
    dashboardStore.setState({
      approvals: { [approval.id]: approval },
      sessions: { [session.id]: session },
    });

    let resolveApprovalFetch!: (res: Response) => void;
    let resolveArchiveFetch!: (res: Response) => void;

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveApprovalFetch = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveArchiveFetch = resolve;
          }),
      );

    const p1 = dashboardStore
      .getState()
      .decideApproval(approval.id, { decision: 'allow' });
    const p2 = dashboardStore
      .getState()
      .decideApproval(approval.id, { decision: 'allow' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveApprovalFetch(
      new Response(
        JSON.stringify({
          ok: true,
          approval: { ...approval, status: 'approved' },
          decision: 'allow',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await Promise.all([p1, p2]);
    expect(dashboardStore.getState().approvals[approval.id]?.status).toBe(
      'approved',
    );

    const a1 = dashboardStore.getState().archiveSession(session.id);
    const a2 = dashboardStore.getState().archiveSession(session.id);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    resolveArchiveFetch(
      new Response(
        JSON.stringify({
          ok: true,
          session: { ...session, status: 'archived' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await Promise.all([a1, a2]);
    expect(dashboardStore.getState().sessions[session.id]?.status).toBe(
      'archived',
    );
  });

  it('preserves inline approvalError when 404/409 refreshSnapshot fails', async () => {
    const approval = makeApproval();
    dashboardStore.setState({
      approvals: { [approval.id]: approval },
    });

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: 'Not found', code: 'NOT_FOUND' }),
          {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
      )
      .mockRejectedValueOnce(new Error('Network down'));

    await dashboardStore
      .getState()
      .decideApproval(approval.id, { decision: 'allow' });

    const state = dashboardStore.getState();
    expect(state.submittingApprovalIds[approval.id]).toBeUndefined();
    expect(state.approvalErrors[approval.id]).toBe('Not found');
  });

  it('uses fallback messages for non-Error rejections in decideApproval and archiveSession', async () => {
    const approval = makeApproval();
    const session = makeSession();
    dashboardStore.setState({
      approvals: { [approval.id]: approval },
      sessions: { [session.id]: session },
    });

    vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce('raw rejection')
      .mockRejectedValueOnce(42);

    await dashboardStore
      .getState()
      .decideApproval(approval.id, { decision: 'deny', reason: 'no' });
    await dashboardStore.getState().archiveSession(session.id);

    const state = dashboardStore.getState();
    expect(state.approvalErrors[approval.id]).toBe(
      'Failed to submit approval decision.',
    );
    expect(state.archiveErrors[session.id]).toBe('Failed to archive session.');
  });

  it('caps recordQuickReply at DEFAULT_MAX_ACTIVITY_ENTRIES and inserts unknown APPROVAL_RESOLVED', () => {
    for (let i = 0; i < DEFAULT_MAX_ACTIVITY_ENTRIES + 5; i += 1) {
      dashboardStore
        .getState()
        .recordQuickReply('s1', `msg-${String(i)}`, 1000 + i);
    }

    const entries = dashboardStore.getState().activityBySessionId.s1 ?? [];
    expect(entries).toHaveLength(DEFAULT_MAX_ACTIVITY_ENTRIES);
    expect(entries[0]?.message).toBe('msg-5');
    expect(entries.at(-1)?.message).toBe(
      `msg-${String(DEFAULT_MAX_ACTIVITY_ENTRIES + 4)}`,
    );

    const unknownApproval = makeApproval({
      id: '00000000-0000-4000-8000-000000000099',
      status: 'rejected',
    });
    dashboardStore.getState().applyWsEvent({
      type: 'APPROVAL_RESOLVED',
      payload: unknownApproval,
    });
    expect(dashboardStore.getState().approvals[unknownApproval.id]).toEqual(
      unknownApproval,
    );
  });
});
