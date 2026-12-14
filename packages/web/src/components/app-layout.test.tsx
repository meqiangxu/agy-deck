import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App.js';
import { MainWorkspace } from '../components/MainWorkspace.js';
import { SidebarNav } from '../components/SidebarNav.js';
import { TopBar } from '../components/TopBar.js';
import { dashboardStore } from '../store/dashboard-store.js';
import * as selectors from '../store/selectors.js';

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
    currentAction: 'Running checks',
    contextUsagePct: 30,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('App 4-zone layout', () => {
  beforeEach(() => {
    dashboardStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders live TopBar counts, WS status, and updates on SESSION_UPSERT', () => {
    dashboardStore.getState().setConnectionStatus('connected');
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: {
        sessions: [
          makeSession('s1', { status: 'running', dirtyFiles: ['a.ts'] }),
          makeSession('s2', { status: 'blocked', dirtyFiles: [] }),
        ],
        approvals: [],
      },
    });

    render(<App connectWs={false} showDevTools={true} />);

    expect(screen.getByTestId('ws-status').textContent).toContain('Connected');
    const countsLabel = screen.getByLabelText('Session counts');
    expect(countsLabel.textContent).toContain('Running1');
    expect(countsLabel.textContent).toContain('Blocked1');
    expect(countsLabel.textContent).toContain('Review1');

    // Live SESSION_UPSERT updates TopBar counts immediately
    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'SESSION_UPSERT',
        payload: makeSession('s3', {
          status: 'running',
          dirtyFiles: ['b.ts'],
        }),
      });
    });

    expect(countsLabel.textContent).toContain('Running2');
    expect(countsLabel.textContent).toContain('Review2');
  });

  it('switches views from the left sidebar', () => {
    render(<App connectWs={false} showDevTools={false} />);

    expect(
      screen.getByRole('heading', { name: 'Mission Control' }),
    ).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: /Review Inbox/i }));
    expect(screen.getByRole('heading', { name: 'Review Inbox' })).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: /Repos & Worktrees/i }));
    expect(
      screen.getByRole('heading', { name: 'Repos & Worktrees' }),
    ).toBeDefined();
  });

  it('opens and closes InspectorDrawer and layers Escape with NewSessionModal', () => {
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: {
        sessions: [makeSession('s1', { title: 'Inspectable Session' })],
        approvals: [],
      },
    });

    render(<App connectWs={false} showDevTools={false} />);

    // Open inspector by clicking the session row
    fireEvent.click(screen.getByText('Inspectable Session'));
    const drawer = screen.getByLabelText('Session Inspector');
    expect(drawer.className).toContain('45vw');

    // Open New Session modal on top of drawer
    fireEvent.click(screen.getByRole('button', { name: /\+ New Session/i }));
    expect(screen.getByRole('dialog', { name: 'New Session' })).toBeDefined();

    // First Escape closes modal only, keeping drawer open
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'New Session' })).toBeNull();
    expect(screen.getByLabelText('Session Inspector')).toBeDefined();

    // Second Escape closes inspector drawer
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByLabelText('Session Inspector')).toBeNull();

    // Re-open and close via Close button
    fireEvent.click(screen.getByText('Inspectable Session'));
    fireEvent.click(screen.getByRole('button', { name: 'Close inspector' }));
    expect(screen.queryByLabelText('Session Inspector')).toBeNull();
  });

  it('calls /api/debug/mock when Seed Mock Data is clicked', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ ok: true, sessions: [], approvals: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    render(<App connectWs={false} showDevTools={true} />);

    fireEvent.click(screen.getByRole('button', { name: /Seed Mock Data/i }));

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/api\/debug\/mock$/),
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  it('renders empty and populated ReviewInboxView split-pane diff view', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          sessionId: 's-review',
          dirtyFiles: ['src/app.ts'],
          diff: [
            'diff --git a/src/app.ts b/src/app.ts',
            '--- a/src/app.ts',
            '+++ b/src/app.ts',
            '@@ -1 +1 @@',
            '-const a = 1;',
            '+const a = 2;',
          ].join('\n'),
          untrackedFiles: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    dashboardStore.getState().setActiveView('review-inbox');
    render(<App connectWs={false} showDevTools={false} />);

    expect(
      screen.getByText(
        'No sessions currently have dirty files awaiting review.',
      ),
    ).toBeDefined();

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: {
          sessions: [
            makeSession('s-review', {
              title: '',
              currentAction: '',
              cwd: '/workspace/fallback-cwd',
              branch: 'feat/review',
              dirtyFiles: ['src/app.ts'],
            }),
          ],
          approvals: [],
        },
      });
    });

    const row = screen.getByRole('button', { name: /s-review/ });
    expect(row.textContent).toContain('/workspace/fallback-cwd');
    expect(row.textContent).toContain('feat/review');
    expect(row.textContent).toContain('1 dirty');

    await waitFor(() => {
      expect(screen.getByText('+const a = 2;')).toBeInTheDocument();
    });
  });

  it('renders MainWorkspace lastError alert and dismisses it', () => {
    render(<App connectWs={false} showDevTools={false} />);

    act(() => {
      dashboardStore.getState().setLastError('Connection failed');
    });

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Connection failed');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(dashboardStore.getState().lastError).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('handles TopBar seedMockData failures and renders connecting/disconnected WS badges', async () => {
    dashboardStore.getState().setConnectionStatus('disconnected');
    render(<App connectWs={false} showDevTools={true} />);

    expect(screen.getByTestId('ws-status').textContent).toContain(
      'Disconnected',
    );
    act(() => {
      dashboardStore.getState().setConnectionStatus('connecting');
    });
    expect(screen.getByTestId('ws-status').textContent).toContain('Connecting');

    vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('Daemon unavailable'))
      .mockRejectedValueOnce('boom');

    const seedButton = screen.getByRole('button', { name: 'Seed Mock Data' });
    fireEvent.click(seedButton);

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        'Daemon unavailable',
      );
    });
    expect(
      screen.getByRole<HTMLButtonElement>('button', {
        name: 'Seed Mock Data',
      }).disabled,
    ).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Seed Mock Data' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        'Failed to seed mock data',
      );
    });
  });

  it('skips unnecessary TopBar, SidebarNav, and MainWorkspace re-renders on no-op heartbeats', () => {
    dashboardStore.getState().setConnectionStatus('connected');
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: {
        sessions: [
          makeSession('s1', {
            status: 'running',
            dirtyFiles: ['a.ts'],
            contextUsagePct: 20,
          }),
        ],
        approvals: [],
      },
    });

    const topBarRenders = vi.fn();
    const sidebarRenders = vi.fn();
    const orderedSessionsSpy = vi.spyOn(selectors, 'selectOrderedSessions');
    const pendingApprovalsSpy = vi.spyOn(selectors, 'selectPendingApprovals');

    render(
      <>
        <Profiler id="top-bar" onRender={topBarRenders}>
          <TopBar showDevTools={false} />
        </Profiler>
        <Profiler id="sidebar-nav" onRender={sidebarRenders}>
          <SidebarNav />
        </Profiler>
        <MainWorkspace />
      </>,
    );

    expect(orderedSessionsSpy).not.toHaveBeenCalled();
    expect(pendingApprovalsSpy).toHaveBeenCalledTimes(1);

    topBarRenders.mockClear();
    sidebarRenders.mockClear();
    pendingApprovalsSpy.mockClear();

    // Heartbeat that leaves counts unchanged
    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'SESSION_UPSERT',
        payload: makeSession('s1', {
          status: 'running',
          dirtyFiles: ['a.ts'],
          contextUsagePct: 55,
          updatedAt: 1_700_000_005_000,
        }),
      });
    });

    expect(topBarRenders).not.toHaveBeenCalled();
    expect(sidebarRenders).not.toHaveBeenCalled();
    expect(orderedSessionsSpy).not.toHaveBeenCalled();
    expect(pendingApprovalsSpy).not.toHaveBeenCalled();

    // Status transition running -> blocked updates TopBar only
    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'SESSION_UPSERT',
        payload: makeSession('s1', {
          status: 'blocked',
          dirtyFiles: ['a.ts'],
          updatedAt: 1_700_000_010_000,
        }),
      });
    });

    expect(topBarRenders).toHaveBeenCalledTimes(1);
    expect(sidebarRenders).not.toHaveBeenCalled();
  });

  it('excludes archived sessions from MainWorkspace active session count', () => {
    const running = makeSession('run-1', { status: 'running' });
    const archived = makeSession('arch-1', { status: 'archived' });

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [running, archived], approvals: [] },
      });
    });

    render(<App connectWs={false} />);

    expect(screen.getByText(/1 active session\(s\)/)).toBeInTheDocument();
  });

  it('closes only ApprovalCard Reject form on Escape while InspectorDrawer stays open', async () => {
    const user = userEvent.setup();
    const session = makeSession('s-1', {
      title: 'Blocked Session',
      status: 'blocked',
    });
    const approval: ApprovalRequest = {
      id: '00000000-0000-4000-8000-000000000054',
      sessionId: 's-1',
      cwd: '/workspace/s-1',
      toolName: 'Bash',
      toolInput: { command: 'pnpm test' },
      status: 'pending',
      createdAt: 1_700_000_000_000,
    };

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [session], approvals: [approval] },
      });
      dashboardStore.getState().selectSession('s-1');
    });

    render(<App connectWs={false} />);

    expect(
      screen.getByRole('dialog', { name: 'Session Inspector' }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Reject' }));
    const reasonInput = screen.getByLabelText('Rejection reason');
    reasonInput.focus();

    await user.keyboard('{Escape}');

    expect(screen.queryByLabelText('Rejection reason')).not.toBeInTheDocument();
    expect(
      screen.getByRole('dialog', { name: 'Session Inspector' }),
    ).toBeInTheDocument();
  });
});
