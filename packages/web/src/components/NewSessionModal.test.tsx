import {
  type CreateSessionResponse,
  type SessionState,
} from '@agy-deck/shared';
import { act, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonApiError } from '../api/client.js';
import { dashboardStore } from '../store/dashboard-store.js';
import {
  NewSessionModal,
  type SessionCreator,
  formatCliLaunchCommand,
} from './NewSessionModal.js';
import { TopBar } from './TopBar.js';

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: 's-existing',
    title: 'Existing Session',
    cwd: '/workspace/app-a',
    repoRoot: '/workspace/app-a',
    branch: 'main',
    isWorktree: false,
    status: 'idle',
    currentAction: 'Waiting',
    contextUsagePct: 20,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 1_000,
    ...overrides,
  };
}

describe('formatCliLaunchCommand', () => {
  it('POSIX single-quote escapes directory and prompt with quotes and spaces', () => {
    expect(
      formatCliLaunchCommand('/workspace/my repo', "Fix it's edge case"),
    ).toBe("cd '/workspace/my repo' && agy -p 'Fix it'\\''s edge case'");
  });
});

describe('NewSessionModal', () => {
  beforeEach(() => {
    dashboardStore.getState().reset();
    dashboardStore.getState().setConnectionStatus('connected');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('opens from TopBar, populates cwd via quick-pick, submits via Cmd/Ctrl+Enter, and selects new session', async () => {
    const user = userEvent.setup();
    const existing = makeSession({
      cwd: '/workspace/app-a/wt-1',
      repoRoot: '/workspace/app-a',
    });
    const created = makeSession({
      id: 's-created-1',
      title: 'New Feature',
      cwd: '/workspace/app-a',
      status: 'running',
    });

    let resolveCreate: ((value: CreateSessionResponse) => void) | undefined;
    const onCreateSession = vi.fn<SessionCreator>(
      () =>
        new Promise<CreateSessionResponse>((resolve) => {
          resolveCreate = resolve;
        }),
    );

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [existing], approvals: [] },
      });
      dashboardStore.getState().setActiveView('repos-worktrees');
    });

    render(
      <>
        <TopBar showDevTools={false} />
        <NewSessionModal onCreateSession={onCreateSession} />
      </>,
    );

    await user.click(screen.getByRole('button', { name: '+ New Session' }));

    const dialog = screen.getByRole('dialog', { name: 'New Session' });
    expect(dialog).toBeInTheDocument();

    const submitBtn = screen.getByRole('button', { name: 'Launch Session' });
    expect(submitBtn).toBeDisabled();

    await user.click(screen.getByRole('button', { name: '/workspace/app-a' }));
    expect(screen.getByLabelText('Working Directory')).toHaveValue(
      '/workspace/app-a',
    );

    const promptInput = screen.getByLabelText('Initial Prompt');
    await user.type(promptInput, 'Build new session modal');
    await user.type(
      screen.getByLabelText('Session Title (optional)'),
      'New Feature',
    );
    expect(submitBtn).toBeEnabled();

    await user.click(promptInput);
    await user.keyboard('{Control>}{Enter}{/Control}');

    expect(screen.getByRole('button', { name: 'Launching...' })).toBeDisabled();
    expect(onCreateSession).toHaveBeenCalledTimes(1);
    expect(onCreateSession.mock.calls[0]?.[0]).toEqual({
      cwd: '/workspace/app-a',
      prompt: 'Build new session modal',
      title: 'New Feature',
    });
    expect(onCreateSession.mock.calls[0]?.[1]?.signal).toBeInstanceOf(
      AbortSignal,
    );

    act(() => {
      resolveCreate?.({ ok: true, session: created });
    });

    await waitFor(() => {
      expect(dashboardStore.getState().isNewSessionModalOpen).toBe(false);
    });
    expect(dashboardStore.getState().activeView).toBe('mission-control');
    expect(dashboardStore.getState().selectedSessionId).toBe('s-created-1');
    expect(dashboardStore.getState().sessions['s-created-1']).toBeDefined();
  });

  it('displays inline error and copyable CLI fallback on failure, preserving draft inputs', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const onCreateSession = vi
      .fn<SessionCreator>()
      .mockRejectedValueOnce(
        new DaemonApiError(
          'Antigravity CLI binary "agy" was not found',
          503,
          'LAUNCH_FAILED',
        ),
      );

    act(() => {
      dashboardStore.getState().setNewSessionModalOpen(true);
    });

    render(<NewSessionModal onCreateSession={onCreateSession} />);

    await user.type(
      screen.getByLabelText('Working Directory'),
      '/workspace/app-b',
    );
    await user.type(
      screen.getByLabelText('Initial Prompt'),
      "Fix 'quotes' here",
    );
    await user.click(screen.getByRole('button', { name: 'Launch Session' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      'Antigravity CLI binary "agy" was not found',
    );
    expect(alert).toHaveTextContent(
      "cd '/workspace/app-b' && agy -p 'Fix '\\''quotes'\\'' here'",
    );

    await user.click(screen.getByRole('button', { name: 'Copy Command' }));
    expect(writeText).toHaveBeenCalledWith(
      "cd '/workspace/app-b' && agy -p 'Fix '\\''quotes'\\'' here'",
    );
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();

    expect(screen.getByLabelText('Working Directory')).toHaveValue(
      '/workspace/app-b',
    );
    expect(screen.getByLabelText('Initial Prompt')).toHaveValue(
      "Fix 'quotes' here",
    );
  });

  it('closes on Escape when not submitting', async () => {
    const user = userEvent.setup();

    act(() => {
      dashboardStore.getState().setNewSessionModalOpen(true);
    });

    render(<NewSessionModal />);
    expect(
      screen.getByRole('dialog', { name: 'New Session' }),
    ).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(dashboardStore.getState().isNewSessionModalOpen).toBe(false);
    });
  });

  it('prevents same-tick duplicate submissions and handles missing clipboard', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', {
      value: undefined,
      configurable: true,
    });

    let rejectFirst: ((reason?: unknown) => void) | undefined;
    const onCreateSession = vi.fn<SessionCreator>(
      () =>
        new Promise<CreateSessionResponse>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );

    act(() => {
      dashboardStore.getState().setNewSessionModalOpen(true);
    });

    render(<NewSessionModal onCreateSession={onCreateSession} />);

    await user.type(
      screen.getByLabelText('Working Directory'),
      '/workspace/app-c',
    );
    await user.type(screen.getByLabelText('Initial Prompt'), 'Test race');

    const form = screen
      .getByRole('button', { name: 'Launch Session' })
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

    expect(onCreateSession).toHaveBeenCalledTimes(1);

    act(() => {
      rejectFirst?.(new Error('Daemon offline'));
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Daemon offline',
    );
    // Clicking Copy Command when clipboard is unavailable must not throw.
    await user.click(screen.getByRole('button', { name: 'Copy Command' }));
    expect(
      screen.queryByRole('button', { name: 'Copied' }),
    ).not.toBeInTheDocument();
  });

  it('does not re-render on unrelated heartbeats and updates when a new directory appears', () => {
    const s1 = makeSession({
      id: 's-1',
      cwd: '/workspace/app-a',
      repoRoot: '/workspace/app-a',
    });

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [s1], approvals: [] },
      });
      dashboardStore.getState().setNewSessionModalOpen(true);
    });

    const onRender = vi.fn();
    render(
      <Profiler id="new-session-modal" onRender={onRender}>
        <NewSessionModal />
      </Profiler>,
    );

    expect(
      screen.getByRole('button', { name: '/workspace/app-a' }),
    ).toBeInTheDocument();
    const initialRenders = onRender.mock.calls.length;

    // Heartbeat with same cwd/repoRoot must not trigger a re-render.
    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'SESSION_UPSERT',
        payload: {
          ...s1,
          currentAction: 'Running tests',
          contextUsagePct: 55,
          updatedAt: 2_000,
        },
      });
    });
    expect(onRender.mock.calls.length).toBe(initialRenders);

    // New directory updates quick-pick chips.
    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'SESSION_UPSERT',
        payload: makeSession({
          id: 's-2',
          cwd: '/workspace/app-b',
          repoRoot: '/workspace/app-b',
          updatedAt: 3_000,
        }),
      });
    });
    expect(
      screen.getByRole('button', { name: '/workspace/app-b' }),
    ).toBeInTheDocument();
    expect(onRender.mock.calls.length).toBeGreaterThan(initialRenders);
  });
});
