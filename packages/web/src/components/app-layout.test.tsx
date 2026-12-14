import { type SessionState } from '@agy-deck/shared';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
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
    expect(pendingApprovalsSpy).not.toHaveBeenCalled();

    topBarRenders.mockClear();
    sidebarRenders.mockClear();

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
});
