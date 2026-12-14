import { type SessionState } from '@agy-deck/shared';
import { GitBranch, Layers } from 'lucide-react';
import { useMemo } from 'react';
import { useDashboardStore } from '../store/dashboard-store.js';
import {
  selectOrderedSessions,
  selectPendingApprovals,
  selectReviewSessions,
} from '../store/selectors.js';

function SessionPreviewRow({
  session,
  onSelect,
}: {
  session: SessionState;
  onSelect: (sessionId: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => {
        onSelect(session.id);
      }}
      className="flex w-full items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900/70 px-4 py-3 text-left transition hover:border-zinc-700 hover:bg-zinc-900"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-zinc-100">
            {session.title || session.id}
          </span>
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">
            {session.status}
          </span>
        </div>
        <div className="mt-1 truncate text-xs text-zinc-400">
          {session.currentAction || session.cwd}
        </div>
      </div>
      <div className="ml-4 flex shrink-0 items-center gap-3 text-xs text-zinc-400">
        {session.branch !== undefined && (
          <span className="inline-flex items-center gap-1 font-mono">
            <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
            {session.branch}
          </span>
        )}
        <span className="font-mono">{session.dirtyFiles.length} dirty</span>
      </div>
    </button>
  );
}

function MissionControlView() {
  const sessions = useDashboardStore((state) => state.sessions);
  const approvals = useDashboardStore((state) => state.approvals);
  const hasHydrated = useDashboardStore((state) => state.hasHydrated);
  const selectSession = useDashboardStore((state) => state.selectSession);

  const orderedSessions = useMemo(
    () => selectOrderedSessions(sessions),
    [sessions],
  );
  const pendingApprovals = useMemo(
    () => selectPendingApprovals(approvals),
    [approvals],
  );

  return (
    <section aria-label="Mission Control" className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold text-zinc-100">
            Mission Control
          </h1>
          <p className="text-sm text-zinc-400">
            {orderedSessions.length} active session(s) ·{' '}
            {pendingApprovals.length} pending approval(s)
          </p>
        </div>
      </div>

      {orderedSessions.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/40 p-8 text-center">
          <Layers
            className="mx-auto mb-2 h-6 w-6 text-zinc-500"
            aria-hidden="true"
          />
          <p className="text-sm font-medium text-zinc-300">
            {hasHydrated
              ? 'No active sessions tracked yet.'
              : 'Waiting for daemon state snapshot...'}
          </p>
          <p className="mt-1 text-xs text-zinc-500">
            Start an agy session or seed mock data to populate Mission Control.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {orderedSessions.map((session) => (
            <SessionPreviewRow
              key={session.id}
              session={session}
              onSelect={(id) => {
                selectSession(id);
              }}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function ReviewInboxView() {
  const sessions = useDashboardStore((state) => state.sessions);
  const selectSession = useDashboardStore((state) => state.selectSession);

  const reviewSessions = useMemo(
    () => selectReviewSessions(sessions),
    [sessions],
  );

  return (
    <section aria-label="Review Inbox" className="space-y-4">
      <div>
        <h1 className="text-lg font-semibold text-zinc-100">Review Inbox</h1>
        <p className="text-sm text-zinc-400">
          {reviewSessions.length} session(s) with uncommitted changes ready for
          review
        </p>
      </div>

      {reviewSessions.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/40 p-8 text-center text-sm text-zinc-400">
          No sessions currently have dirty files awaiting review.
        </div>
      ) : (
        <div className="space-y-2">
          {reviewSessions.map((session) => (
            <SessionPreviewRow
              key={session.id}
              session={session}
              onSelect={(id) => {
                selectSession(id, 'diff');
              }}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function ReposWorktreesView() {
  const sessions = useDashboardStore((state) => state.sessions);
  const selectSession = useDashboardStore((state) => state.selectSession);

  const orderedSessions = useMemo(
    () => selectOrderedSessions(sessions),
    [sessions],
  );

  return (
    <section aria-label="Repos & Worktrees" className="space-y-4">
      <div>
        <h1 className="text-lg font-semibold text-zinc-100">
          Repos &amp; Worktrees
        </h1>
        <p className="text-sm text-zinc-400">
          Repository and worktree topology across {orderedSessions.length}{' '}
          session(s)
        </p>
      </div>

      {orderedSessions.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/40 p-8 text-center text-sm text-zinc-400">
          No repositories or worktrees detected yet.
        </div>
      ) : (
        <div className="space-y-2">
          {orderedSessions.map((session) => (
            <SessionPreviewRow
              key={session.id}
              session={session}
              onSelect={(id) => {
                selectSession(id);
              }}
            />
          ))}
        </div>
      )}
    </section>
  );
}

/** Center workspace rendering the active dashboard view and error banner. */
export function MainWorkspace() {
  const activeView = useDashboardStore((state) => state.activeView);
  const lastError = useDashboardStore((state) => state.lastError);
  const setLastError = useDashboardStore((state) => state.setLastError);

  const renderView = () => {
    switch (activeView) {
      case 'mission-control':
        return <MissionControlView />;
      case 'review-inbox':
        return <ReviewInboxView />;
      case 'repos-worktrees':
        return <ReposWorktreesView />;
    }
  };

  return (
    <main className="min-w-0 flex-1 overflow-y-auto bg-zinc-950/30 p-6">
      {lastError !== null && (
        <div
          role="alert"
          className="mb-4 flex items-center justify-between rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-200"
        >
          <span>{lastError}</span>
          <button
            type="button"
            onClick={() => {
              setLastError(null);
            }}
            className="ml-4 text-xs font-medium text-rose-300 underline hover:text-rose-100"
          >
            Dismiss
          </button>
        </div>
      )}
      {renderView()}
    </main>
  );
}
