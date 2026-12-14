import { type SessionState } from '@agy-deck/shared';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App.js';
import { dashboardStore } from '../store/dashboard-store.js';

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

  it('renders empty and populated ReviewInboxView rows and opens diff inspector', () => {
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

    fireEvent.click(row);
    expect(dashboardStore.getState().selectedSessionId).toBe('s-review');
    expect(dashboardStore.getState().inspectorTab).toBe('diff');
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
});
