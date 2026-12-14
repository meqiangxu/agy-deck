import {
  type ApprovalRequest,
  type SessionHandoffResponse,
  type SessionState,
} from '@agy-deck/shared';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonApiError } from '../api/client.js';
import { MissionControlView } from '../features/mission-control/MissionControlView.js';
import { dashboardStore } from '../store/dashboard-store.js';
import { HandoffModal, type SessionHandoffSender } from './HandoffModal.js';
import { InspectorDrawer } from './inspector/InspectorDrawer.js';

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: 's-parent',
    title: 'Parent Session',
    cwd: '/workspace/app-a',
    repoRoot: '/workspace/app-a',
    branch: 'main',
    isWorktree: false,
    status: 'running',
    currentAction: 'Implementing feature',
    contextUsagePct: 92,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 2_000,
    ...overrides,
  };
}

function makeApproval(
  overrides: Partial<ApprovalRequest> = {},
): ApprovalRequest {
  return {
    id: '00000000-0000-4000-8000-000000000099',
    sessionId: 's-parent',
    cwd: '/workspace/app-a',
    toolName: 'Bash',
    toolInput: { command: 'pnpm test' },
    status: 'pending',
    createdAt: 1_500,
    ...overrides,
  };
}

describe('HandoffModal', () => {
  beforeEach(() => {
    dashboardStore.getState().reset();
    dashboardStore.getState().setConnectionStatus('connected');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('opens from InspectorHeader with critical highlight, submits handoff, and jumps to child session', async () => {
    const user = userEvent.setup();
    const parent = makeSession({
      id: 's-parent',
      title: 'Parent Session',
      contextUsagePct: 95,
    });
    const child = makeSession({
      id: 's-child',
      title: 'Child Continuation',
      parentSessionId: 's-parent',
      contextUsagePct: 5,
      status: 'running',
    });

    let resolveHandoff: ((value: SessionHandoffResponse) => void) | undefined;
    const onHandoff = vi.fn<SessionHandoffSender>(
      () =>
        new Promise<SessionHandoffResponse>((resolve) => {
          resolveHandoff = resolve;
        }),
    );

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [parent], approvals: [] },
      });
      dashboardStore.getState().selectSession('s-parent', 'activity');
    });

    render(
      <>
        <InspectorDrawer />
        <HandoffModal onHandoff={onHandoff} />
      </>,
    );

    const headerHandoffBtn = screen.getByRole('button', { name: 'Handoff' });
    expect(headerHandoffBtn).toHaveAttribute('data-highlighted', 'true');

    await user.click(headerHandoffBtn);

    const dialog = screen.getByRole('dialog', { name: 'One-Click Handoff' });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent('95%');
    expect(screen.getByText(/Context usage is above 90%/i)).toBeInTheDocument();

    await user.type(
      screen.getByLabelText('Additional Handoff Instructions (optional)'),
      'Finish unit tests',
    );
    await user.click(screen.getByRole('button', { name: 'Confirm Handoff' }));

    expect(
      screen.getByText(
        'Generating handoff summary and launching new session...',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Handing Off...' }),
    ).toBeDisabled();

    expect(onHandoff).toHaveBeenCalledTimes(1);
    expect(onHandoff.mock.calls[0]?.[0]).toBe('s-parent');
    expect(onHandoff.mock.calls[0]?.[1]).toEqual({
      prompt: 'Finish unit tests',
    });
    expect(onHandoff.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);

    act(() => {
      resolveHandoff?.({
        ok: true,
        parentSessionId: 's-parent',
        childSession: child,
        summary: 'Completed API wiring; remaining: unit tests.',
      });
    });

    expect(await screen.findByText('Handoff Complete')).toBeInTheDocument();
    expect(
      screen.getByText('Completed API wiring; remaining: unit tests.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Parent: Parent Session (s-parent)'),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: 'Jump to New Session' }),
    );

    expect(dashboardStore.getState().handoffSessionId).toBeNull();
    expect(dashboardStore.getState().selectedSessionId).toBe('s-child');
    expect(dashboardStore.getState().sessions['s-child']).toBeDefined();
    expect(
      screen.getByRole('button', { name: /Parent: Parent Session/i }),
    ).toBeInTheDocument();
  });

  it('handles 501/404 unavailable vs session errors and preserves form values', async () => {
    const user = userEvent.setup();
    const parent = makeSession({
      id: 's-err',
      title: '   ',
      contextUsagePct: 40,
    });

    const onHandoff = vi
      .fn<SessionHandoffSender>()
      .mockRejectedValueOnce(new DaemonApiError('Not found', 404, 'NOT_FOUND'))
      .mockRejectedValueOnce(
        new DaemonApiError('Session "s-err" not found', 404, 'NOT_FOUND'),
      );

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [parent], approvals: [] },
      });
      dashboardStore.getState().openHandoff('s-err');
    });

    render(<HandoffModal onHandoff={onHandoff} />);

    await user.type(
      screen.getByLabelText('Target Directory (optional)'),
      '/workspace/wt-2',
    );
    await user.click(screen.getByRole('button', { name: 'Confirm Handoff' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Handoff endpoint is not available yet on the daemon.',
    );
    expect(screen.getByLabelText('Target Directory (optional)')).toHaveValue(
      '/workspace/wt-2',
    );

    await user.click(screen.getByRole('button', { name: 'Confirm Handoff' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Session "s-err" not found',
    );
  });

  it('renders missing-session fallback when session disappears', () => {
    act(() => {
      dashboardStore.getState().openHandoff('missing-session');
    });

    render(<HandoffModal />);
    expect(
      screen.getByText('Session is no longer available.'),
    ).toBeInTheDocument();
  });

  it('closes on Escape without closing InspectorDrawer and suppresses AttentionQueue Enter', async () => {
    const user = userEvent.setup();
    const parent = makeSession({ id: 's-parent' });
    const approval = makeApproval({ sessionId: 's-parent' });

    const fetchMock = vi.spyOn(globalThis, 'fetch');

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [parent], approvals: [approval] },
      });
      dashboardStore.getState().selectSession('s-parent', 'activity');
    });

    render(
      <>
        <MissionControlView />
        <InspectorDrawer />
        <HandoffModal />
      </>,
    );

    const [firstHandoffBtn] = screen.getAllByRole('button', {
      name: 'Handoff',
    });
    expect(firstHandoffBtn).toBeDefined();
    if (firstHandoffBtn) {
      await user.click(firstHandoffBtn);
    }
    expect(
      screen.getByRole('dialog', { name: 'One-Click Handoff' }),
    ).toBeInTheDocument();

    // Pressing Enter while HandoffModal is open must NOT trigger approval.
    await user.keyboard('{Enter}');
    expect(fetchMock).not.toHaveBeenCalled();

    // Pressing Escape closes HandoffModal while keeping InspectorDrawer open.
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(dashboardStore.getState().handoffSessionId).toBeNull();
    });
    expect(dashboardStore.getState().selectedSessionId).toBe('s-parent');
    expect(screen.getByTestId('inspector-drawer')).toBeInTheDocument();
  });

  it('prevents same-tick duplicate handoff submissions', async () => {
    const parent = makeSession({ id: 's-parent-race' });
    let resolveFirst: ((value: SessionHandoffResponse) => void) | undefined;
    const onHandoff = vi.fn<SessionHandoffSender>(
      () =>
        new Promise<SessionHandoffResponse>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [parent], approvals: [] },
      });
      dashboardStore.getState().openHandoff('s-parent-race');
    });

    render(<HandoffModal onHandoff={onHandoff} />);

    const form = screen
      .getByRole('button', { name: 'Confirm Handoff' })
      .closest('form');
    expect(form).not.toBeNull();
    act(() => {
      form?.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      form?.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });

    expect(onHandoff).toHaveBeenCalledTimes(1);

    act(() => {
      resolveFirst?.({
        ok: true,
        parentSessionId: 's-parent-race',
        childSession: makeSession({
          id: 's-child-race',
          parentSessionId: 's-parent-race',
        }),
        summary: 'Done',
      });
    });

    expect(await screen.findByText('Handoff Complete')).toBeInTheDocument();
  });

  it('blocks Escape and backdrop close while submitting, and closes on backdrop when idle', async () => {
    const user = userEvent.setup();
    const parent = makeSession({ id: 's-parent-busy' });
    let resolveHandoff: ((value: SessionHandoffResponse) => void) | undefined;
    const onHandoff = vi.fn<SessionHandoffSender>(
      () =>
        new Promise<SessionHandoffResponse>((resolve) => {
          resolveHandoff = resolve;
        }),
    );

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [parent], approvals: [] },
      });
      dashboardStore.getState().openHandoff('s-parent-busy');
    });

    const { container } = render(<HandoffModal onHandoff={onHandoff} />);
    const backdrop = container.firstElementChild?.firstElementChild ?? null;
    expect(backdrop).not.toBeNull();

    // Backdrop click closes when idle.
    if (backdrop) {
      fireEvent.click(backdrop);
    }
    expect(dashboardStore.getState().handoffSessionId).toBeNull();

    // Re-open and start submitting.
    act(() => {
      dashboardStore.getState().openHandoff('s-parent-busy');
    });
    await user.click(screen.getByRole('button', { name: 'Confirm Handoff' }));
    expect(
      screen.getByRole('button', { name: 'Handing Off...' }),
    ).toBeDisabled();

    // Escape and backdrop click are blocked while submitting.
    await user.keyboard('{Escape}');
    const activeBackdrop =
      container.firstElementChild?.firstElementChild ?? null;
    if (activeBackdrop) {
      fireEvent.click(activeBackdrop);
    }
    expect(dashboardStore.getState().handoffSessionId).toBe('s-parent-busy');

    act(() => {
      resolveHandoff?.({
        ok: true,
        parentSessionId: 's-parent-busy',
        childSession: makeSession({
          id: 's-child-busy',
          title: '   ',
          parentSessionId: 's-parent-busy',
        }),
        summary: '   ',
      });
    });

    expect(await screen.findByText('Handoff Complete')).toBeInTheDocument();
    // Empty summary and childSession.title fallbacks:
    expect(screen.getByText('No summary text returned.')).toBeInTheDocument();
    expect(screen.getByText('s-child-busy')).toBeInTheDocument();

    // Post-success Close button closes the modal.
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(dashboardStore.getState().handoffSessionId).toBeNull();
  });

  it('closes missing-session fallback via Close button', async () => {
    const user = userEvent.setup();
    act(() => {
      dashboardStore.getState().openHandoff('missing-session');
    });

    render(<HandoffModal />);
    expect(
      screen.getByText('Session is no longer available.'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(dashboardStore.getState().handoffSessionId).toBeNull();
  });

  it('aborts in-flight handoff on unmount and ignores late resolve/reject', async () => {
    const user = userEvent.setup();
    const parent = makeSession({ id: 's-unmount' });
    const capturedSignals: AbortSignal[] = [];
    let resolveFirst: ((value: SessionHandoffResponse) => void) | undefined;
    let rejectSecond: ((reason?: unknown) => void) | undefined;

    const onHandoff = vi
      .fn<SessionHandoffSender>()
      .mockImplementationOnce((_id, _req, options) => {
        if (options?.signal) {
          capturedSignals.push(options.signal);
        }
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      })
      .mockImplementationOnce((_id, _req, options) => {
        if (options?.signal) {
          capturedSignals.push(options.signal);
        }
        return new Promise((_resolve, reject) => {
          rejectSecond = reject;
        });
      });

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [parent], approvals: [] },
      });
      dashboardStore.getState().openHandoff('s-unmount');
    });

    const firstRender = render(<HandoffModal onHandoff={onHandoff} />);
    await user.click(screen.getByRole('button', { name: 'Confirm Handoff' }));
    expect(capturedSignals[0]?.aborted).toBe(false);

    firstRender.unmount();
    expect(capturedSignals[0]?.aborted).toBe(true);

    // Late resolve after unmount must not add child session.
    await act(async () => {
      resolveFirst?.({
        ok: true,
        parentSessionId: 's-unmount',
        childSession: makeSession({
          id: 's-child-late',
          parentSessionId: 's-unmount',
        }),
        summary: 'Late',
      });
      await Promise.resolve();
    });
    expect(dashboardStore.getState().sessions['s-child-late']).toBeUndefined();

    // Second mount: late reject after unmount must not throw.
    const secondRender = render(<HandoffModal onHandoff={onHandoff} />);
    await user.click(screen.getByRole('button', { name: 'Confirm Handoff' }));
    secondRender.unmount();
    expect(capturedSignals[1]?.aborted).toBe(true);

    await act(async () => {
      rejectSecond?.(new Error('Aborted'));
      await Promise.resolve();
    });
  });

  it('formats 501 unavailable, generic Error, and non-Error handoff failures', async () => {
    const user = userEvent.setup();
    const parent = makeSession({ id: 's-fmt' });
    const onHandoff = vi
      .fn<SessionHandoffSender>()
      .mockRejectedValueOnce(new DaemonApiError('Not implemented', 501))
      .mockRejectedValueOnce(new Error('Process crashed'))
      .mockRejectedValueOnce('string error');

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [parent], approvals: [] },
      });
      dashboardStore.getState().openHandoff('s-fmt');
    });

    render(<HandoffModal onHandoff={onHandoff} />);

    await user.click(screen.getByRole('button', { name: 'Confirm Handoff' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Handoff endpoint is not available yet on the daemon.',
    );

    await user.click(screen.getByRole('button', { name: 'Confirm Handoff' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Process crashed',
    );

    await user.click(screen.getByRole('button', { name: 'Confirm Handoff' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Failed to hand off session.',
    );
  });

  it('classifies 404 SESSION_NOT_FOUND, 404 NOT_FOUND session error, and 501 route-unavailable consistently', async () => {
    const user = userEvent.setup();
    const parent = makeSession({ id: 's-err' });

    const onHandoff = vi
      .fn<SessionHandoffSender>()
      .mockRejectedValueOnce(
        new DaemonApiError('Not found', 404, 'SESSION_NOT_FOUND'),
      )
      .mockRejectedValueOnce(
        new DaemonApiError('Session "s-err" not found', 404, 'NOT_FOUND'),
      )
      .mockRejectedValueOnce(new DaemonApiError('Not Implemented', 501));

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [parent], approvals: [] },
      });
      dashboardStore.getState().openHandoff('s-err');
    });

    render(<HandoffModal onHandoff={onHandoff} />);

    await user.click(screen.getByRole('button', { name: 'Confirm Handoff' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not found');

    await user.click(screen.getByRole('button', { name: 'Confirm Handoff' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Session "s-err" not found',
    );

    await user.click(screen.getByRole('button', { name: 'Confirm Handoff' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Handoff endpoint is not available yet on the daemon.',
    );
  });
});
