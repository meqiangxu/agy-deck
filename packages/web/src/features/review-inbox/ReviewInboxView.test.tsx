import {
  type SessionDiffResponse,
  type SessionReplyRequest,
  type SessionReplyResponse,
  type SessionState,
} from '@agy-deck/shared';
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Profiler } from 'react';
import { DaemonApiError } from '../../api/client.js';
import { dashboardStore } from '../../store/dashboard-store.js';
import { createHttpWsTransport } from '../../transport/http-ws-transport.js';
import {
  resetDashboardTransport,
  setDashboardTransport,
} from '../../transport/registry.js';
import { useDaemonConnection } from '../../ws/use-daemon-connection.js';
import { ReviewInboxView } from './ReviewInboxView.js';

function makeSession(
  overrides: Partial<SessionState> & { readonly id: string },
): SessionState {
  return {
    title: `Session ${overrides.id}`,
    cwd: `/repos/${overrides.id}`,
    repoRoot: '/repos/agy-deck',
    branch: 'main',
    isWorktree: false,
    status: 'idle',
    currentAction: 'Waiting for review',
    contextUsagePct: 40,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeDiff(sessionId: string, file = 'src/app.ts'): SessionDiffResponse {
  return {
    sessionId,
    dirtyFiles: [file],
    diff: [
      `diff --git a/${file} b/${file}`,
      `--- a/${file}`,
      `+++ b/${file}`,
      '@@ -1,2 +1,2 @@',
      '-const oldVal = 1;',
      `+const newVal = '${sessionId}';`,
    ].join('\n'),
    untrackedFiles: [],
  };
}

describe('ReviewInboxView', () => {
  beforeEach(() => {
    dashboardStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('loads the hinted inbox session instead of the first dirty session', async () => {
    const sessions = ['a', 'b'].map((id) =>
      makeSession({ id, dirtyFiles: ['src/app.ts'] }),
    );
    const diffFetcher = vi.fn((id: string) => Promise.resolve(makeDiff(id)));
    const transport = createHttpWsTransport();
    transport.subscribe = (handlers) => {
      handlers.onNavigate?.({ view: 'review-inbox', sessionId: 'b' });
      handlers.onSnapshot?.({ sessions, approvals: [] });
      return () => undefined;
    };
    setDashboardTransport(transport);
    try {
      const connection = renderHook(() => {
        useDaemonConnection();
      });
      render(<ReviewInboxView diffFetcher={diffFetcher} />);
      await screen.findByText("+const newVal = 'b';");
      expect(diffFetcher).toHaveBeenCalledWith('b', expect.anything());
      expect(dashboardStore.getState().selectedSessionId).toBeNull();
      connection.unmount();
    } finally {
      resetDashboardTransport();
    }
  });

  it('renders empty state when no non-archived dirty sessions exist', () => {
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: {
        sessions: [
          makeSession({ id: 'clean-1', dirtyFiles: [] }),
          makeSession({
            id: 'archived-1',
            status: 'archived',
            dirtyFiles: ['a.ts'],
          }),
        ],
        approvals: [],
      },
    });

    const diffFetcher = vi.fn();
    render(<ReviewInboxView diffFetcher={diffFetcher} />);

    expect(
      screen.getByText(
        'No sessions currently have dirty files awaiting review.',
      ),
    ).toBeInTheDocument();
    expect(diffFetcher).not.toHaveBeenCalled();
  });

  it('lists dirty sessions with metadata, auto-selects first, and switches with abort', async () => {
    const user = userEvent.setup();
    const s1 = makeSession({
      id: 's1',
      title: 'First Review',
      branch: 'feat/first',
      isWorktree: true,
      dirtyFiles: ['src/shared.ts'],
      conflictWithSessionIds: ['s2', 's2'],
    });
    const s2 = makeSession({
      id: 's2',
      title: '',
      cwd: '/repos/wt-s2',
      branch: 'feat/second',
      dirtyFiles: ['src/shared.ts', 'src/other.ts'],
      conflictWithSessionIds: ['s1'],
    });

    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [s1, s2], approvals: [] },
    });

    const signals: AbortSignal[] = [];
    const diffFetcher = vi.fn(
      (sessionId: string, options?: { readonly signal?: AbortSignal }) => {
        if (options?.signal) {
          signals.push(options.signal);
        }
        if (sessionId === 's1') {
          return Promise.resolve(makeDiff('s1', 'src/shared.ts'));
        }
        return Promise.resolve({
          ...makeDiff('s2', 'src/other.ts'),
          dirtyFiles: ['src/shared.ts', 'src/other.ts'],
          untrackedFiles: [
            { path: 'new-file.ts', content: 'export const x = 1;' },
          ],
        });
      },
    );

    render(<ReviewInboxView diffFetcher={diffFetcher} />);

    const nav = screen.getByRole('navigation', {
      name: 'Sessions awaiting review',
    });
    expect(nav).toHaveTextContent('First Review');
    expect(nav).toHaveTextContent('Worktree');
    expect(nav).toHaveTextContent('1 conflict');
    expect(nav).toHaveTextContent('s2');
    expect(nav).toHaveTextContent('2 dirty');

    await waitFor(() => {
      expect(screen.getByText("+const newVal = 's1';")).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /s2/i }));

    await waitFor(() => {
      expect(screen.getByText("+const newVal = 's2';")).toBeInTheDocument();
    });
    expect(screen.getByText('+ new-file.ts')).toBeInTheDocument();
    expect(screen.getByTestId('review-dirty-files-list')).toHaveTextContent(
      'Overlap',
    );
    expect(signals.length).toBeGreaterThanOrEqual(2);
  });

  it('handles Refresh, 404/501 unavailable, and SESSION_NOT_FOUND errors', async () => {
    const user = userEvent.setup();
    const s1 = makeSession({
      id: 's1',
      dirtyFiles: ['a.ts'],
    });
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [s1], approvals: [] },
    });

    const diffFetcher = vi
      .fn()
      .mockRejectedValueOnce(new DaemonApiError('Not implemented', 501))
      .mockRejectedValueOnce(
        new DaemonApiError('Session not found', 404, 'SESSION_NOT_FOUND'),
      )
      .mockResolvedValueOnce(makeDiff('s1', 'a.ts'));

    render(<ReviewInboxView diffFetcher={diffFetcher} />);

    await waitFor(() => {
      expect(screen.getByText('Diff preview unavailable')).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Session not found');
    });

    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(screen.getByText("+const newVal = 's1';")).toBeInTheDocument();
    });
  });

  it('falls back to next dirty session or empty state when active session is cleaned or archived', async () => {
    const s1 = makeSession({ id: 's1', title: 'S1', dirtyFiles: ['a.ts'] });
    const s2 = makeSession({ id: 's2', title: 'S2', dirtyFiles: ['b.ts'] });
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [s1, s2], approvals: [] },
    });

    const diffFetcher = vi.fn((sessionId: string) =>
      Promise.resolve(makeDiff(sessionId)),
    );

    render(<ReviewInboxView diffFetcher={diffFetcher} />);

    await waitFor(() => {
      expect(screen.getByText("+const newVal = 's1';")).toBeInTheDocument();
    });

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'SESSION_UPSERT',
        payload: { ...s1, dirtyFiles: [], updatedAt: 1_700_000_005_000 },
      });
    });

    await waitFor(() => {
      expect(screen.getByText("+const newVal = 's2';")).toBeInTheDocument();
    });

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'SESSION_UPSERT',
        payload: {
          ...s2,
          status: 'archived',
          updatedAt: 1_700_000_006_000,
        },
      });
    });

    expect(
      screen.getByText(
        'No sessions currently have dirty files awaiting review.',
      ),
    ).toBeInTheDocument();
  });

  it('sends feedback via Send Back to Agent, records activity, supports Cmd+Enter, and isolates drafts', async () => {
    const user = userEvent.setup();
    const s1 = makeSession({ id: 's1', title: 'S1', dirtyFiles: ['a.ts'] });
    const s2 = makeSession({ id: 's2', title: 'S2', dirtyFiles: ['b.ts'] });
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [s1, s2], approvals: [] },
    });

    const diffFetcher = vi.fn((sessionId: string) =>
      Promise.resolve(makeDiff(sessionId)),
    );

    let resolveS1Reply!: (value: SessionReplyResponse) => void;
    const onSendReply = vi.fn(
      (sessionId: string, _request: SessionReplyRequest) => {
        if (sessionId === 's1') {
          return new Promise<SessionReplyResponse>((resolve) => {
            resolveS1Reply = resolve;
          });
        }
        return Promise.reject(
          new DaemonApiError('Session s2 missing', 404, 'SESSION_NOT_FOUND'),
        );
      },
    );

    render(
      <ReviewInboxView diffFetcher={diffFetcher} onSendReply={onSendReply} />,
    );

    const textarea = screen.getByLabelText('Review feedback');
    const sendBtn = screen.getByRole('button', { name: 'Send Back to Agent' });
    expect(sendBtn).toBeDisabled();

    await user.type(textarea, '   ');
    expect(sendBtn).toBeDisabled();

    await user.clear(textarea);
    await user.type(textarea, '  Please add unit tests  ');
    expect(sendBtn).toBeEnabled();

    await user.click(sendBtn);
    expect(onSendReply).toHaveBeenCalledWith('s1', {
      message: 'Please add unit tests',
    });
    expect(screen.getByRole('button', { name: 'Sending...' })).toBeDisabled();

    // Switch to s2 while s1 is in flight: independent draft & enabled button
    await user.click(screen.getByRole('button', { name: /S2/i }));
    expect(screen.getByLabelText('Review feedback')).toHaveValue('');

    await user.type(screen.getByLabelText('Review feedback'), 'Fix lint');
    await user.keyboard('{Control>}{Enter}{/Control}');

    await waitFor(() => {
      expect(screen.getByTestId('review-toast')).toHaveTextContent(
        'Session s2 missing',
      );
    });
    // Error preserves draft for s2
    expect(screen.getByLabelText('Review feedback')).toHaveValue('Fix lint');

    // Dismiss error toast
    await user.click(
      screen.getByRole('button', { name: 'Dismiss notification' }),
    );
    expect(screen.queryByTestId('review-toast')).not.toBeInTheDocument();

    // Resolve s1 reply
    await act(async () => {
      resolveS1Reply({
        ok: true,
        sessionId: 's1',
        repliedAt: 1_700_000_010_000,
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId('review-toast')).toHaveTextContent(
      'Review feedback sent back to agent.',
    );
    const s1Activities = dashboardStore.getState().activityBySessionId.s1;
    expect(
      s1Activities?.some(
        (entry) =>
          entry.kind === 'reply' &&
          entry.message.includes('Please add unit tests'),
      ),
    ).toBe(true);

    // Switch back to s1: draft was cleared
    await user.click(screen.getByRole('button', { name: /S1/i }));
    expect(screen.getByLabelText('Review feedback')).toHaveValue('');
  });

  it('guards against same-tick double-submit and cleans up toast timers on unmount', async () => {
    const user = userEvent.setup();
    const s1 = makeSession({ id: 's1', title: 'S1', dirtyFiles: ['a.ts'] });
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [s1], approvals: [] },
    });

    const diffFetcher = vi.fn((sessionId: string) =>
      Promise.resolve(makeDiff(sessionId)),
    );

    let resolveReply!: (value: SessionReplyResponse) => void;
    const onSendReply = vi.fn(
      () =>
        new Promise<SessionReplyResponse>((resolve) => {
          resolveReply = resolve;
        }),
    );

    const { unmount } = render(
      <ReviewInboxView diffFetcher={diffFetcher} onSendReply={onSendReply} />,
    );

    const textarea = screen.getByLabelText('Review feedback');
    await user.type(textarea, 'Check edge cases');

    // Trigger two rapid submissions before React re-renders disabled state
    await user.keyboard(
      '{Control>}{Enter}{/Control}{Control>}{Enter}{/Control}',
    );
    expect(onSendReply).toHaveBeenCalledTimes(1);

    // Unmount while in-flight, then resolve: activity recorded, no timer leak
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    unmount();
    const setTimeoutCallsBeforeResolve = setTimeoutSpy.mock.calls.length;

    await act(async () => {
      resolveReply({
        ok: true,
        sessionId: 's1',
        repliedAt: 1_700_000_020_000,
      });
      await Promise.resolve();
    });

    expect(setTimeoutSpy.mock.calls.length).toBe(setTimeoutCallsBeforeResolve);
    expect(
      dashboardStore
        .getState()
        .activityBySessionId.s1?.some(
          (entry) =>
            entry.kind === 'reply' &&
            entry.message.includes('Check edge cases'),
        ),
    ).toBe(true);
  });

  it('avoids re-renders on unrelated clean/archived heartbeats and uses zinc tone', async () => {
    const dirty1 = makeSession({
      id: 's1',
      title: 'Dirty 1',
      dirtyFiles: ['src/app.ts'],
    });
    const cleanPeer = makeSession({
      id: 'clean-peer',
      title: 'Clean Peer',
      dirtyFiles: [],
    });
    const archivedPeer = makeSession({
      id: 'archived-peer',
      title: 'Archived Peer',
      status: 'archived',
      dirtyFiles: ['src/old.ts'],
    });

    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: {
        sessions: [dirty1, cleanPeer, archivedPeer],
        approvals: [],
      },
    });

    const diffFetcher = vi.fn((sessionId: string) =>
      Promise.resolve(makeDiff(sessionId)),
    );
    const onRender = vi.fn();

    render(
      <Profiler id="review-inbox" onRender={onRender}>
        <ReviewInboxView diffFetcher={diffFetcher} />
      </Profiler>,
    );

    await waitFor(() => {
      expect(screen.getAllByTestId('diff-file-card').length).toBeGreaterThan(0);
    });
    expect(screen.getAllByTestId('diff-file-card')[0]).toHaveClass(
      'border-zinc-800',
    );

    const rendersAfterLoad = onRender.mock.calls.length;

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'SESSION_UPSERT',
        payload: {
          ...cleanPeer,
          currentAction: 'Thinking...',
          updatedAt: 1_700_000_010_000,
        },
      });
      dashboardStore.getState().applyWsEvent({
        type: 'SESSION_UPSERT',
        payload: {
          ...archivedPeer,
          updatedAt: 1_700_000_011_000,
        },
      });
    });

    expect(onRender.mock.calls.length).toBe(rendersAfterLoad);
  });

  it('auto-refreshes diff after Send Back to Agent without refetching unrelated sessions', async () => {
    const user = userEvent.setup();
    const s1 = makeSession({ id: 's1', title: 'S1', dirtyFiles: ['a.ts'] });
    const s2 = makeSession({ id: 's2', title: 'S2', dirtyFiles: ['b.ts'] });
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [s1, s2], approvals: [] },
    });

    let s1Calls = 0;
    let s2Calls = 0;
    const diffFetcher = vi.fn((sessionId: string) => {
      if (sessionId === 's1') {
        s1Calls += 1;
        return Promise.resolve({
          ...makeDiff('s1', 'a.ts'),
          diff:
            s1Calls === 1
              ? 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-v1\n+v1-edited'
              : 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-v1\n+v2-after-reply',
        });
      }
      s2Calls += 1;
      return Promise.resolve(makeDiff('s2'));
    });

    let resolveS1Reply!: (value: SessionReplyResponse) => void;
    const onSendReply = vi.fn(
      () =>
        new Promise<SessionReplyResponse>((resolve) => {
          resolveS1Reply = resolve;
        }),
    );

    render(
      <ReviewInboxView diffFetcher={diffFetcher} onSendReply={onSendReply} />,
    );

    await waitFor(() => {
      expect(screen.getByText('+v1-edited')).toBeInTheDocument();
    });

    await user.type(screen.getByLabelText('Review feedback'), 'Update v2');
    await user.click(
      screen.getByRole('button', { name: 'Send Back to Agent' }),
    );

    await act(async () => {
      resolveS1Reply({
        ok: true,
        sessionId: 's1',
        repliedAt: 1_700_000_030_000,
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByText('+v2-after-reply')).toBeInTheDocument();
    });
    expect(s1Calls).toBe(2);

    // Reply completing for background session s1 while viewing s2 does not
    // re-fetch s2
    await user.click(screen.getByRole('button', { name: /S2/i }));
    await waitFor(() => {
      expect(s2Calls).toBe(1);
    });

    act(() => {
      dashboardStore
        .getState()
        .recordQuickReply('s1', 'Background reply', 1_700_000_040_000);
    });
    await Promise.resolve();
    expect(s2Calls).toBe(1);
  });

  it('shows session error instead of unavailable for daemon 404 NOT_FOUND in diff and feedback bar', async () => {
    const user = userEvent.setup();
    const s1 = makeSession({ id: 's1', title: 'S1', dirtyFiles: ['a.ts'] });
    dashboardStore.getState().applyWsEvent({
      type: 'INIT_STATE',
      payload: { sessions: [s1], approvals: [] },
    });

    const diffFetcher = vi
      .fn()
      .mockRejectedValue(
        new DaemonApiError('Session "s1" not found', 404, 'NOT_FOUND'),
      );
    const onSendReply = vi
      .fn()
      .mockRejectedValue(
        new DaemonApiError('Session "s1" not found', 404, 'NOT_FOUND'),
      );

    render(
      <ReviewInboxView diffFetcher={diffFetcher} onSendReply={onSendReply} />,
    );

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Session "s1" not found',
      );
    });
    expect(
      screen.queryByText('Diff preview unavailable'),
    ).not.toBeInTheDocument();

    await user.type(screen.getByLabelText('Review feedback'), 'Check');
    await user.click(
      screen.getByRole('button', { name: 'Send Back to Agent' }),
    );

    await waitFor(() => {
      expect(screen.getByTestId('review-toast')).toHaveTextContent(
        'Session "s1" not found',
      );
    });
  });
});
