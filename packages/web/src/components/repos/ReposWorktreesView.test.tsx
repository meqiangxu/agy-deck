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

  it('renders NonGitSection overlapping dirty files, header summary, and session actions', async () => {
    const user = userEvent.setup();
    const scratchA = makeSession({
      id: 'scratch-a',
      title: 'Scratch A',
      cwd: '/tmp/scratch',
      repoRoot: undefined,
      dirtyFiles: ['notes.md'],
    });
    const scratchB = makeSession({
      id: 'scratch-b',
      title: '',
      cwd: '/tmp/scratch',
      repoRoot: undefined,
      dirtyFiles: ['notes.md'],
    });

    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [scratchA, scratchB], approvals: [] },
    });

    render(<ReposWorktreesView />);

    const nonGit = screen.getByTestId('non-git-section');
    expect(
      within(nonGit).getByText('Overlapping Dirty Files'),
    ).toBeInTheDocument();
    expect(within(nonGit).getByText('notes.md')).toBeInTheDocument();

    const pillButtons = within(nonGit).getAllByRole('button', {
      name: /Scratch A|scratch-b/,
    });
    expect(pillButtons.length).toBeGreaterThanOrEqual(2);

    // Click overlap session pill for scratch-b (fallback to id).
    const scratchBPill = within(nonGit).getAllByRole('button', {
      name: 'scratch-b',
    })[0];
    expect(scratchBPill).toBeDefined();
    if (scratchBPill) {
      await user.click(scratchBPill);
    }
    expect(dashboardStore.getState().selectedSessionId).toBe('scratch-b');
    expect(dashboardStore.getState().inspectorTab).toBe('diff');

    // Click Non-Git header summary button ('1 dirty file').
    await user.click(
      within(nonGit).getByRole('button', { name: '1 dirty file' }),
    );
    expect(dashboardStore.getState().inspectorTab).toBe('diff');

    // Click session title button -> opens activity tab.
    const scratchAButtons = within(nonGit).getAllByRole('button', {
      name: 'Scratch A',
    });
    const scratchATitleBtn = scratchAButtons.at(-1);
    expect(scratchATitleBtn).toBeDefined();
    if (scratchATitleBtn) {
      await user.click(scratchATitleBtn);
    }
    expect(dashboardStore.getState().selectedSessionId).toBe('scratch-a');
    expect(dashboardStore.getState().inspectorTab).toBe('activity');

    // Click per-session Diff button -> opens diff tab.
    const diffBtn = within(nonGit).getAllByRole('button', { name: 'Diff' })[0];
    expect(diffBtn).toBeDefined();
    if (diffBtn) {
      await user.click(diffBtn);
    }
    expect(dashboardStore.getState().selectedSessionId).toBe('scratch-a');
    expect(dashboardStore.getState().inspectorTab).toBe('diff');
  });

  it('opens owning dirty session on Diff when clicking RepoGroupCard worktree summary button', async () => {
    const user = userEvent.setup();
    const s1 = makeSession({
      id: 'wt-dirty-1',
      title: 'WT Dirty',
      cwd: '/repos/app-wt',
      repoRoot: '/repos/app',
      branch: 'feat/wt',
      isWorktree: true,
      dirtyFiles: ['src/one.ts', 'src/two.ts'],
    });

    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [s1], approvals: [] },
    });

    render(<ReposWorktreesView />);

    await user.click(screen.getByRole('button', { name: '2 dirty files' }));
    expect(dashboardStore.getState().selectedSessionId).toBe('wt-dirty-1');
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
