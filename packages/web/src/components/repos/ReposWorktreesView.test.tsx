import { type SessionState } from '@agy-deck/shared';
import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../../App.js';
import { dashboardStore } from '../../store/dashboard-store.js';
import { ReposWorktreesView } from './ReposWorktreesView.js';

function makeSession(
  overrides: Partial<SessionState> & { readonly id: string },
): SessionState {
  return {
    title: overrides.id,
    cwd: '/repos/agy-deck',
    isWorktree: false,
    status: 'running',
    currentAction: 'Working',
    contextUsagePct: 30,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('ReposWorktreesView', () => {
  beforeEach(() => {
    dashboardStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders empty state when no active sessions exist', () => {
    render(<ReposWorktreesView />);
    expect(
      screen.getByText('No active repositories or sessions'),
    ).toBeInTheDocument();
  });

  it('groups repos, marks worktrees, flags overlaps, and opens Inspector tabs', async () => {
    const user = userEvent.setup();
    const auth = makeSession({
      id: 'mock-session-auth',
      title: 'Auth refactor',
      cwd: '/repos/agy-deck',
      repoRoot: '/repos/agy-deck',
      branch: 'feat/auth',
      isWorktree: false,
      dirtyFiles: ['src/auth/session.ts'],
    });
    const billing = makeSession({
      id: 'mock-session-billing',
      title: 'Billing checkout',
      cwd: '/repos/agy-deck-wt-billing',
      repoRoot: '/repos/agy-deck',
      branch: 'feat/billing',
      isWorktree: true,
      dirtyFiles: ['src/auth/session.ts', 'src/billing/pay.ts'],
    });
    const scratch = makeSession({
      id: 'scratch-1',
      title: 'Scratchpad',
      cwd: '/tmp/scratch',
      dirtyFiles: [],
    });

    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [auth, billing, scratch], approvals: [] },
    });

    render(<ReposWorktreesView />);

    expect(screen.getByTestId('repo-group-card')).toBeInTheDocument();
    expect(screen.getByText('agy-deck')).toBeInTheDocument();
    expect(screen.getByText('Main')).toBeInTheDocument();
    expect(screen.getByText('Worktree')).toBeInTheDocument();
    expect(screen.getByTestId('overlapping-files-banner')).toHaveTextContent(
      'src/auth/session.ts',
    );
    expect(screen.getByTestId('non-git-section')).toHaveTextContent(
      'Scratchpad',
    );

    // Clicking session name in worktree row opens Inspector to Live Activity.
    const worktreeRows = screen.getAllByTestId('worktree-row');
    const mainRow = worktreeRows[0];
    expect(mainRow).toBeDefined();
    if (!mainRow) {
      return;
    }
    await user.click(
      within(mainRow).getByRole('button', { name: 'Auth refactor' }),
    );
    expect(dashboardStore.getState().selectedSessionId).toBe(
      'mock-session-auth',
    );
    expect(dashboardStore.getState().inspectorTab).toBe('activity');

    // Clicking Diff button on session opens Inspector to Code Diff.
    await user.click(
      screen.getByRole('button', { name: 'View diff for Billing checkout' }),
    );
    expect(dashboardStore.getState().selectedSessionId).toBe(
      'mock-session-billing',
    );
    expect(dashboardStore.getState().inspectorTab).toBe('diff');

    // Clicking session pill in Overlapping Dirty Files banner opens Code Diff.
    const banner = screen.getByTestId('overlapping-files-banner');
    await user.click(
      within(banner).getByRole('button', { name: 'Auth refactor' }),
    );
    expect(dashboardStore.getState().selectedSessionId).toBe(
      'mock-session-auth',
    );
    expect(dashboardStore.getState().inspectorTab).toBe('diff');
  });

  it('navigates via App shell, toggles Show archived, and picks dirty owner', async () => {
    const user = userEvent.setup();
    const cleanFirst = makeSession({
      id: 'a-clean',
      title: 'Clean First',
      cwd: '/repos/app',
      repoRoot: '/repos/app',
      dirtyFiles: [],
    });
    const dirtySecond = makeSession({
      id: 'b-dirty',
      title: 'Dirty Owner',
      cwd: '/repos/app',
      repoRoot: '/repos/app',
      dirtyFiles: ['src/main.ts'],
    });
    const archived = makeSession({
      id: 'z-archived',
      title: 'Old Archived',
      cwd: '/repos/app',
      repoRoot: '/repos/app',
      status: 'archived',
    });

    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: {
        sessions: [cleanFirst, dirtySecond, archived],
        approvals: [],
      },
    });

    render(<App connectWs={false} showDevTools={false} />);

    await user.click(screen.getByRole('button', { name: 'Repos & Worktrees' }));
    expect(screen.getByTestId('repos-worktrees-view')).toBeInTheDocument();

    // Archived session is hidden until toggled.
    expect(screen.queryByText('Old Archived')).not.toBeInTheDocument();
    await user.click(screen.getByLabelText(/Show archived \(1\)/i));
    expect(screen.getByText('Old Archived')).toBeInTheDocument();

    // Clicking dirty file chip opens the owning dirty session (b-dirty).
    await user.click(screen.getByRole('button', { name: 'src/main.ts' }));
    expect(dashboardStore.getState().selectedSessionId).toBe('b-dirty');
    expect(dashboardStore.getState().inspectorTab).toBe('diff');
  });

  it('prefers non-archived owner and preserves overlap markers in RepoGroupCard', async () => {
    const user = userEvent.setup();
    const archivedOwner = makeSession({
      id: 'a-archived',
      title: 'Archived Owner',
      cwd: '/repos/app',
      repoRoot: '/repos/app',
      status: 'archived',
      dirtyFiles: ['shared.ts', 'old.ts'],
    });
    const activeOwner = makeSession({
      id: 'b-active',
      title: 'Active Owner',
      cwd: '/repos/app',
      repoRoot: '/repos/app',
      status: 'running',
      dirtyFiles: ['shared.ts'],
    });
    const activePeer = makeSession({
      id: 'c-peer',
      title: 'Active Peer',
      cwd: '/repos/app',
      repoRoot: '/repos/app',
      status: 'idle',
      dirtyFiles: ['shared.ts', 'peer.ts'],
    });

    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: {
        sessions: [archivedOwner, activeOwner, activePeer],
        approvals: [],
      },
    });

    render(<App connectWs={false} showDevTools={false} />);
    await user.click(screen.getByRole('button', { name: 'Repos & Worktrees' }));
    await user.click(screen.getByLabelText(/Show archived \(1\)/i));

    // Overlapping file shows conflict banner and prefers non-archived owner.
    expect(screen.getByTestId('overlapping-files-banner')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'shared.ts' }));
    expect(dashboardStore.getState().selectedSessionId).toBe('b-active');

    await user.click(screen.getByRole('button', { name: 'peer.ts' }));
    expect(dashboardStore.getState().selectedSessionId).toBe('c-peer');

    await user.click(screen.getByRole('button', { name: 'old.ts' }));
    expect(dashboardStore.getState().selectedSessionId).toBe('a-archived');
  });

  it('persists showArchivedSessions across view switches and stays synced', async () => {
    const user = userEvent.setup();
    const active = makeSession({
      id: 'active-1',
      title: 'Active Session',
      cwd: '/repos/app',
      repoRoot: '/repos/app',
      status: 'running',
    });
    const archived = makeSession({
      id: 'arch-1',
      title: 'Archived Session',
      cwd: '/repos/app',
      repoRoot: '/repos/app',
      status: 'archived',
    });

    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [active, archived], approvals: [] },
    });

    render(<App connectWs={false} showDevTools={false} />);

    await user.click(screen.getByRole('button', { name: 'Repos & Worktrees' }));
    const checkbox = screen.getByLabelText(/Show archived \(1\)/i);
    expect(checkbox).not.toBeChecked();

    await user.click(checkbox);
    expect(dashboardStore.getState().showArchivedSessions).toBe(true);
    expect(screen.getByText('Archived Session')).toBeInTheDocument();

    // Switch to Mission Control: toggle stays enabled and shows Archived lane.
    await user.click(screen.getByRole('button', { name: 'Mission Control' }));
    expect(
      screen.getByRole('button', { name: /Show Archived/i }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Archived Session')).toBeInTheDocument();

    // Switch back to Repos & Worktrees: toggle and archived session persist.
    await user.click(screen.getByRole('button', { name: 'Repos & Worktrees' }));
    expect(screen.getByLabelText(/Show archived \(1\)/i)).toBeChecked();
    expect(screen.getByText('Archived Session')).toBeInTheDocument();
  });
});
