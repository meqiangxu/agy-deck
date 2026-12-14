import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dashboardStore } from '../../store/dashboard-store.js';
import { MissionControlView } from './MissionControlView.js';

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: 's1',
    title: 'Session One',
    cwd: '/workspace/app-a',
    repoRoot: '/workspace/app-a',
    branch: 'main',
    isWorktree: false,
    status: 'running',
    currentAction: 'Running Vitest',
    contextUsagePct: 40,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 2000,
    ...overrides,
  };
}

function makeApproval(
  overrides: Partial<ApprovalRequest> = {},
): ApprovalRequest {
  return {
    id: '00000000-0000-4000-8000-000000000010',
    sessionId: 's2',
    cwd: '/workspace/app-b',
    toolName: 'Bash',
    toolInput: { command: 'pnpm lint' },
    status: 'pending',
    createdAt: 1500,
    ...overrides,
  };
}

describe('MissionControlView integration', () => {
  beforeEach(() => {
    dashboardStore.getState().reset();
    dashboardStore.getState().setConnectionStatus('connected');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reacts to INIT_STATE, APPROVAL_CREATED, and APPROVAL_RESOLVED', async () => {
    const user = userEvent.setup();
    const s1 = makeSession({ id: 's1', title: 'Active Runner' });
    const s2 = makeSession({
      id: 's2',
      title: 'Blocked Runner',
      status: 'blocked',
      repoRoot: '/workspace/app-b',
    });
    const approval = makeApproval();

    let resolveFetch: ((value: Response) => void) | undefined;
    const fetchPromise = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockReturnValue(fetchPromise);

    render(<MissionControlView />);

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [s1, s2], approvals: [] },
      });
    });

    expect(
      screen.queryByRole('region', { name: 'Attention Queue' }),
    ).not.toBeInTheDocument();

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'APPROVAL_CREATED',
        payload: approval,
      });
    });

    const queue = screen.getByRole('region', { name: 'Attention Queue' });
    expect(within(queue).getByText('pnpm lint')).toBeInTheDocument();

    await user.click(within(queue).getByRole('button', { name: /Approve/ }));
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(
        new RegExp(`/api/approvals/${approval.id}/decide$`),
      ),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ decision: 'allow' }),
      }),
    );

    expect(
      within(queue).getByRole('button', { name: /Approve/ }),
    ).toBeDisabled();

    await act(async () => {
      resolveFetch?.(
        new Response(
          JSON.stringify({
            ok: true,
            approval: { ...approval, status: 'approved' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await fetchPromise;
    });

    expect(
      screen.queryByRole('region', { name: 'Attention Queue' }),
    ).not.toBeInTheDocument();
  });

  it('submits inline Reject reason through MissionControlView', async () => {
    const user = userEvent.setup();
    const s1 = makeSession({ id: 's2', title: 'Blocked Runner' });
    const approval = makeApproval();

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          approval: {
            ...approval,
            status: 'rejected',
            reason: 'Run vitest instead',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [s1], approvals: [approval] },
      });
    });

    render(<MissionControlView />);

    await user.click(screen.getByRole('button', { name: 'Reject' }));
    await user.type(
      screen.getByLabelText('Rejection reason'),
      'Run vitest instead',
    );
    await user.click(screen.getByRole('button', { name: 'Confirm Reject' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(`/api/approvals/${approval.id}/decide$`),
        ),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            decision: 'deny',
            reason: 'Run vitest instead',
          }),
        }),
      );
    });

    expect(
      screen.queryByRole('region', { name: 'Attention Queue' }),
    ).not.toBeInTheDocument();
  });

  it('preserves selectedSessionId across Status/Repo and Archived toggles', async () => {
    const user = userEvent.setup();
    const s1 = makeSession({ id: 's1', title: 'Alpha Session' });
    const s2 = makeSession({
      id: 's2',
      title: 'Archived Session',
      status: 'archived',
      repoRoot: undefined,
    });

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [s1, s2], approvals: [] },
      });
    });

    render(<MissionControlView />);

    expect(screen.queryByTestId('lane-archived')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('session-card-s1'));
    expect(dashboardStore.getState().selectedSessionId).toBe('s1');

    await user.click(screen.getByRole('button', { name: 'Repo' }));
    expect(dashboardStore.getState().selectedSessionId).toBe('s1');
    expect(
      screen.getByTestId('repo-group-/workspace/app-a'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Show Archived (1)' }));
    expect(dashboardStore.getState().selectedSessionId).toBe('s1');
    expect(screen.getByText('Other / No Git Repo')).toBeInTheDocument();
  });

  it('opens Inspector Diff tab on Diff click and archives via API', async () => {
    const user = userEvent.setup();
    const s1 = makeSession({ id: 's1', title: 'Diffable Session' });

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          session: { ...s1, status: 'archived' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [s1], approvals: [] },
      });
    });

    render(<MissionControlView />);

    const card = screen.getByTestId('session-card-s1');
    await user.click(within(card).getByRole('button', { name: 'Diff' }));
    expect(dashboardStore.getState().selectedSessionId).toBe('s1');
    expect(dashboardStore.getState().inspectorTab).toBe('diff');

    await user.click(within(card).getByRole('button', { name: 'Archive' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/api\/sessions\/s1\/archive$/),
        expect.objectContaining({ method: 'POST' }),
      );
    });

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'SESSION_UPSERT',
        payload: { ...s1, status: 'archived' },
      });
    });

    expect(screen.queryByTestId('session-card-s1')).not.toBeInTheDocument();
  });

  it('opens and dismisses the handoff banner with blank title fallback', async () => {
    const user = userEvent.setup();
    const s1 = makeSession({ id: 's-handoff', title: '   ' });

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [s1], approvals: [] },
      });
    });

    render(<MissionControlView />);

    await user.click(screen.getByRole('button', { name: 'Handoff' }));
    const banner = screen.getByRole('status');
    expect(banner).toHaveTextContent(
      'Handoff requested for session s-handoff.',
    );

    await user.click(within(banner).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(dashboardStore.getState().handoffSessionId).toBeNull();
  });

  it('renders empty state and all-archived repo grouping state', async () => {
    const user = userEvent.setup();
    render(<MissionControlView />);

    expect(
      screen.getByText('No active Antigravity sessions'),
    ).toBeInTheDocument();

    const archived = makeSession({
      id: 's-arch',
      title: 'Archived Repo Session',
      status: 'archived',
      repoRoot: '/workspace/app-a',
    });

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [archived], approvals: [] },
      });
      dashboardStore.getState().setMissionControlGroupBy('repo');
    });

    expect(screen.getByText('All sessions are archived')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show Archived (1)' }));
    expect(
      screen.getByTestId('repo-group-/workspace/app-a'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('session-card-s-arch')).toBeInTheDocument();
  });
});
