import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonApiError } from '../../api/client.js';
import { App } from '../../App.js';
import { dashboardStore } from '../../store/dashboard-store.js';
import { InspectorDrawer } from './InspectorDrawer.js';

function makeSession(
  overrides: Partial<SessionState> & { readonly id: string },
): SessionState {
  return {
    title: overrides.id,
    cwd: '/repos/agy-deck',
    repoRoot: '/repos/agy-deck',
    branch: 'main',
    isWorktree: false,
    status: 'running',
    currentAction: 'Editing src/app.ts',
    contextUsagePct: 45,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('InspectorDrawer', () => {
  beforeEach(() => {
    dashboardStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders header metadata, lineage link, and closes on button or Escape', async () => {
    const user = userEvent.setup();
    const parent = makeSession({
      id: 'parent-1',
      title: 'Parent Session',
      cwd: '/repos/agy-deck',
    });
    const child = makeSession({
      id: 'child-1',
      title: 'Child Worktree',
      cwd: '/repos/agy-deck-wt',
      branch: 'feat/child',
      isWorktree: true,
      parentSessionId: 'parent-1',
      conflictWithSessionIds: ['peer-1'],
    });
    const orphan = makeSession({
      id: 'orphan-1',
      title: 'Orphan Child',
      parentSessionId: 'missing-parent',
    });

    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [parent, child, orphan], approvals: [] },
    });
    dashboardStore.getState().selectSession('child-1', 'diff');

    render(<InspectorDrawer />);

    const dialog = screen.getByRole('dialog', { name: 'Session Inspector' });
    expect(dialog).toBeInTheDocument();
    expect(dialog.className).toContain('md:w-[45vw]');
    expect(screen.getByText('Child Worktree')).toBeInTheDocument();
    expect(screen.getByText('feat/child')).toBeInTheDocument();
    expect(screen.getByText('Worktree')).toBeInTheDocument();
    expect(screen.getByText('/repos/agy-deck-wt')).toBeInTheDocument();
    expect(screen.getByTestId('inspector-conflict-badge')).toHaveTextContent(
      '1 conflict',
    );

    // Clicking parent lineage switches to parent session while preserving tab.
    await user.click(
      screen.getByRole('button', { name: /Parent: Parent Session/i }),
    );
    expect(dashboardStore.getState().selectedSessionId).toBe('parent-1');
    expect(dashboardStore.getState().inspectorTab).toBe('diff');

    // Missing parent renders non-interactive badge.
    act(() => {
      dashboardStore.getState().selectSession('orphan-1');
    });
    expect(
      screen.queryByRole('button', { name: /missing-parent/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByText('Parent: missing-parent')).toBeInTheDocument();

    // Escape closes the drawer.
    await user.keyboard('{Escape}');
    expect(dashboardStore.getState().selectedSessionId).toBeNull();

    // Re-open and close via button.
    act(() => {
      dashboardStore.getState().selectSession('child-1');
    });
    await user.click(screen.getByRole('button', { name: 'Close inspector' }));
    expect(dashboardStore.getState().selectedSessionId).toBeNull();
  });

  it('switches tabs via click and ArrowRight/ArrowLeft keyboard navigation', async () => {
    const user = userEvent.setup();
    const session = makeSession({ id: 's-1', title: 'Tab Nav Session' });
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [session], approvals: [] },
    });
    dashboardStore.getState().selectSession('s-1');

    render(<InspectorDrawer />);

    const activityTab = screen.getByRole('tab', { name: 'Live Activity' });
    const diffTab = screen.getByRole('tab', { name: 'Code Diff' });
    const replyTab = screen.getByRole('tab', { name: 'Quick Reply' });

    expect(activityTab).toHaveAttribute('aria-selected', 'true');
    activityTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(diffTab).toHaveAttribute('aria-selected', 'true');
    expect(diffTab).toHaveFocus();

    await user.keyboard('{ArrowRight}');
    expect(replyTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowLeft}');
    expect(diffTab).toHaveAttribute('aria-selected', 'true');

    await user.click(activityTab);
    expect(activityTab).toHaveAttribute('aria-selected', 'true');
  });

  it('renders Live Activity timeline and approval history with filters', async () => {
    const user = userEvent.setup();
    const session = makeSession({
      id: 's-1',
      currentAction: 'Running vitest',
      updatedAt: 2_000,
    });
    const approvals: ApprovalRequest[] = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        sessionId: 's-1',
        cwd: '/repos/agy-deck',
        toolName: 'run_command',
        toolInput: { command: 'rm -rf build' },
        status: 'rejected',
        reason: 'Use pnpm clean instead',
        createdAt: 3_000,
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        sessionId: 's-1',
        cwd: '/repos/agy-deck',
        toolName: 'write_to_file',
        toolInput: { path: 'src/index.ts' },
        status: 'pending',
        createdAt: 4_000,
      },
    ];

    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [session], approvals },
    });
    dashboardStore.getState().selectSession('s-1', 'activity');

    render(<InspectorDrawer />);

    expect(screen.getByText('Running vitest')).toBeInTheDocument();
    expect(screen.getByText('run_command')).toBeInTheDocument();
    expect(
      screen.getByText('Reason: Use pnpm clean instead'),
    ).toBeInTheDocument();
    expect(screen.getByText('pending')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Approvals' }));
    expect(screen.queryByText('Running vitest')).not.toBeInTheDocument();
    expect(screen.getByText('run_command')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Status' }));
    expect(screen.getByText('Running vitest')).toBeInTheDocument();
    expect(screen.queryByText('run_command')).not.toBeInTheDocument();
  });

  it('renders Code Diff clean state, loaded diff, 404 fallback, and refresh', async () => {
    const user = userEvent.setup();
    const clean = makeSession({ id: 'clean-1', dirtyFiles: [] });
    const dirty = makeSession({
      id: 'dirty-1',
      dirtyFiles: ['src/auth/session.ts'],
    });
    const peer = makeSession({
      id: 'peer-1',
      cwd: '/repos/agy-deck-wt',
      isWorktree: true,
      dirtyFiles: ['src/auth/session.ts'],
    });

    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [clean, dirty, peer], approvals: [] },
    });
    dashboardStore.getState().selectSession('clean-1', 'diff');

    const diffFetcher = vi
      .fn()
      .mockRejectedValueOnce(new DaemonApiError('Not found', 404))
      .mockResolvedValueOnce({
        sessionId: 'dirty-1',
        diff: 'diff --git a/src/auth/session.ts b/src/auth/session.ts\n+const ok = true;',
        dirtyFiles: ['src/auth/session.ts'],
        untrackedFiles: [{ path: 'src/new.ts', content: 'export {};' }],
      });

    render(<InspectorDrawer diffFetcher={diffFetcher} />);
    expect(screen.getByText(/Working tree is clean/i)).toBeInTheDocument();

    // Switch to dirty session -> hits 404 fallback while keeping dirtyFiles.
    act(() => {
      dashboardStore.getState().selectSession('dirty-1', 'diff');
    });
    await waitFor(() => {
      expect(screen.getByText('Diff preview unavailable')).toBeInTheDocument();
    });
    expect(screen.getByText('src/auth/session.ts')).toBeInTheDocument();
    expect(screen.getByText('Overlap')).toBeInTheDocument();

    // Click Refresh -> loads diff + untracked files.
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(screen.getByTestId('diff-preview-panel')).toBeInTheDocument();
    });
    expect(screen.getByText(/\+const ok = true;/)).toBeInTheDocument();
    expect(screen.getByText('+ src/new.ts')).toBeInTheDocument();
  });

  it('handles Quick Reply validation, archived guard, Cmd+Enter, and errors', async () => {
    const user = userEvent.setup();
    const active = makeSession({ id: 's-1', status: 'idle' });
    const archived = makeSession({ id: 's-arch', status: 'archived' });
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [active, archived], approvals: [] },
    });
    dashboardStore.getState().selectSession('s-1', 'reply');

    const onSendReply = vi
      .fn()
      .mockRejectedValueOnce(new Error('Daemon offline'))
      .mockRejectedValueOnce(new DaemonApiError('Not implemented', 501))
      .mockResolvedValueOnce({
        ok: true,
        sessionId: 's-1',
        repliedAt: 5_000,
      });

    render(<InspectorDrawer onSendReply={onSendReply} />);

    const textarea = screen.getByLabelText('Send Instruction to Session');
    const sendButton = screen.getByRole('button', { name: 'Send Reply' });
    expect(sendButton).toBeDisabled();

    await user.type(textarea, '   ');
    expect(sendButton).toBeDisabled();

    await user.clear(textarea);
    await user.type(textarea, 'Run pnpm test');
    expect(sendButton).toBeEnabled();

    // First submit fails and preserves draft.
    await user.click(sendButton);
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Daemon offline');
    });
    expect(textarea).toHaveValue('Run pnpm test');

    // Second submit hits 501 unavailable and shows friendly message.
    await user.click(sendButton);
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Quick Reply endpoint is not available yet on the daemon.',
      );
    });
    expect(textarea).toHaveValue('Run pnpm test');

    // Third submit via Meta+Enter succeeds and clears draft.
    await user.click(textarea);
    await user.keyboard('{Meta>}{Enter}{/Meta}');
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(
        'Reply dispatched to session.',
      );
    });
    expect(textarea).toHaveValue('');

    // Archived session disables input and submit.
    act(() => {
      dashboardStore.getState().selectSession('s-arch', 'reply');
    });
    expect(
      screen.getByText(/archived and cannot receive new replies/i),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send Reply' })).toBeDisabled();
  });

  it('opens Live Activity on SessionCard click and Code Diff on Diff click', async () => {
    const user = userEvent.setup();
    const session = makeSession({ id: 'card-1', title: 'Card Session' });
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [session], approvals: [] },
    });

    render(<App connectWs={false} showDevTools={false} />);

    const card = screen.getAllByTestId('session-card-card-1')[0];
    expect(card).toBeDefined();
    if (!card) {
      return;
    }

    await user.click(card);
    expect(dashboardStore.getState().selectedSessionId).toBe('card-1');
    expect(dashboardStore.getState().inspectorTab).toBe('activity');

    dashboardStore.getState().closeInspector();
    const diffButtons = screen.getAllByRole('button', { name: 'Diff' });
    const firstDiffBtn = diffButtons[0];
    expect(firstDiffBtn).toBeDefined();
    if (!firstDiffBtn) {
      return;
    }

    await user.click(firstDiffBtn);
    expect(dashboardStore.getState().selectedSessionId).toBe('card-1');
    expect(dashboardStore.getState().inspectorTab).toBe('diff');
  });

  it('renders missing-session fallback when selectedSessionId is absent', () => {
    dashboardStore.getState().selectSession('nonexistent-id');
    render(<InspectorDrawer />);

    expect(
      screen.getByText('Session no longer available.'),
    ).toBeInTheDocument();
  });

  it('re-fetches CodeDiffTab on same-length dirtyFiles change and shows errors/binary', async () => {
    const s1 = makeSession({ id: 'diff-1', dirtyFiles: ['a.ts'] });
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [s1], approvals: [] },
    });
    dashboardStore.getState().selectSession('diff-1', 'diff');

    const diffFetcher = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValueOnce({
        sessionId: 'diff-1',
        diff: '',
        dirtyFiles: ['b.ts'],
        untrackedFiles: [{ path: 'logo.png', binary: true }],
      });

    render(<InspectorDrawer diffFetcher={diffFetcher} />);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Network timeout');
    });

    // Replace ['a.ts'] with ['b.ts'] (same length) triggers re-fetch.
    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'SESSION_UPSERT',
        payload: makeSession({
          id: 'diff-1',
          dirtyFiles: ['b.ts'],
          updatedAt: s1.updatedAt + 1_000,
        }),
      });
    });

    await waitFor(() => {
      expect(screen.getByText('+ logo.png')).toBeInTheDocument();
    });
    expect(screen.getByText('Binary file omitted.')).toBeInTheDocument();
    expect(diffFetcher).toHaveBeenCalledTimes(2);
  });

  it('isolates in-flight QuickReplyTab submits across session switches', async () => {
    const user = userEvent.setup();
    const s1 = makeSession({ id: 's-1', title: 'Session A', status: 'idle' });
    const s2 = makeSession({ id: 's-2', title: 'Session B', status: 'idle' });
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [s1, s2], approvals: [] },
    });
    dashboardStore.getState().selectSession('s-1', 'reply');

    let resolveReply!: (value: {
      ok: true;
      sessionId: string;
      repliedAt: number;
    }) => void;
    const onSendReply = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveReply = resolve;
        }),
    );

    render(<InspectorDrawer onSendReply={onSendReply} />);

    await user.type(
      screen.getByLabelText('Send Instruction to Session'),
      'Reply for A',
    );
    await user.click(screen.getByRole('button', { name: 'Send Reply' }));

    // Switch to Session B while Session A's reply is still in-flight.
    act(() => {
      dashboardStore.getState().selectSession('s-2', 'reply');
    });
    expect(screen.getByLabelText('Send Instruction to Session')).toBeEnabled();

    // Resolve Session A's reply; Session B must stay idle.
    await act(async () => {
      resolveReply({ ok: true, sessionId: 's-1', repliedAt: 9_000 });
      await Promise.resolve();
    });

    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    // Switch back to Session A and verify its success state and cleared draft.
    act(() => {
      dashboardStore.getState().selectSession('s-1', 'reply');
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      'Reply dispatched to session.',
    );
    expect(screen.getByLabelText('Send Instruction to Session')).toHaveValue(
      '',
    );
  });
});
