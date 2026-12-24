import { type SessionState } from '@agy-deck/shared';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitFork,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { memo, useCallback, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { StatusBadge } from '../../components/common/StatusBadge.js';
import { UnifiedDiffViewer } from '../../components/diff/UnifiedDiffViewer.js';
import {
  type SessionDiffFetcher,
  useSessionDiff,
} from '../../components/diff/useSessionDiff.js';
import { type SessionReplySender } from '../../hooks/useSessionReplyComposer.js';
import {
  getUniqueConflictCount,
  normalizeSessionDirtyFileKey,
} from '../../lib/repo-grouping.js';
import { useDashboardStore } from '../../store/dashboard-store.js';
import {
  selectOtherSessionsDirtyFileKeys,
  selectReviewSessions,
} from '../../store/selectors.js';
import { ReviewFeedbackBar } from './ReviewFeedbackBar.js';
import { ReviewSessionList } from './ReviewSessionList.js';

/** Props for {@link ReviewInboxView}. */
export interface ReviewInboxViewProps {
  readonly diffFetcher?: SessionDiffFetcher;
  readonly onSendReply?: SessionReplySender;
}

interface ReviewSessionDetailProps {
  readonly session: SessionState;
  readonly diffFetcher?: SessionDiffFetcher;
  readonly onSendReply?: SessionReplySender;
  readonly onInspectSession: (sessionId: string) => void;
  readonly onReplyRecorded: (
    sessionId: string,
    message: string,
    repliedAt: number,
  ) => void;
}

const ReviewSessionDetail = memo(function ReviewSessionDetail({
  session,
  diffFetcher,
  onSendReply,
  onInspectSession,
  onReplyRecorded,
}: ReviewSessionDetailProps) {
  const peerDirtyFileKeys = useDashboardStore(
    useShallow((state) =>
      selectOtherSessionsDirtyFileKeys(state.sessions, session.id),
    ),
  );
  const {
    diffState,
    displayedDirtyFiles,
    conflictingKeys,
    showCleanBanner,
    refresh,
  } = useSessionDiff({
    session,
    peerDirtyFileKeys,
    diffFetcher,
  });

  const title = session.title.trim() || session.id;
  const conflictCount = getUniqueConflictCount(session);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/50">
      <header className="flex shrink-0 flex-wrap items-start justify-between gap-3 border-b border-zinc-800 bg-zinc-900/80 px-5 py-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-base font-semibold text-zinc-100">
              {title}
            </h2>
            <StatusBadge status={session.status} />
            {session.branch !== undefined && (
              <span className="inline-flex items-center gap-1 rounded bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-300">
                <GitBranch className="h-3 w-3" aria-hidden="true" />
                {session.branch}
              </span>
            )}
            {session.isWorktree && (
              <span className="inline-flex items-center gap-1 rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300">
                <GitFork className="h-3 w-3" aria-hidden="true" />
                Worktree
              </span>
            )}
            {conflictCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-950/40 px-2 py-0.5 text-xs font-medium text-rose-300">
                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                {conflictCount} {conflictCount === 1 ? 'conflict' : 'conflicts'}
              </span>
            )}
          </div>
          <p className="truncate font-mono text-xs text-zinc-400">
            {session.cwd}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => {
              onInspectSession(session.id);
            }}
            className="inline-flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-700"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            Inspect
          </button>
          <button
            type="button"
            onClick={() => {
              void refresh();
            }}
            disabled={diffState.status === 'loading'}
            className="inline-flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-700 disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                diffState.status === 'loading' ? 'animate-spin' : ''
              }`}
              aria-hidden="true"
            />
            Refresh
          </button>
        </div>
      </header>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
        {displayedDirtyFiles.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              Dirty Files ({displayedDirtyFiles.length})
            </h3>
            <ul
              className="flex flex-wrap gap-1.5"
              data-testid="review-dirty-files-list"
            >
              {displayedDirtyFiles.map((file) => {
                const key = normalizeSessionDirtyFileKey(session, file);
                const hasConflict = conflictingKeys.has(key);
                return (
                  <li
                    key={file}
                    className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 font-mono text-xs ${
                      hasConflict
                        ? 'border-rose-500/40 bg-rose-950/30 text-rose-200'
                        : 'border-zinc-800 bg-zinc-900/70 text-zinc-300'
                    }`}
                  >
                    <FileCode2
                      className="h-3.5 w-3.5 shrink-0 text-zinc-400"
                      aria-hidden="true"
                    />
                    <span>{file}</span>
                    {hasConflict && (
                      <span className="inline-flex items-center gap-1 rounded bg-rose-500/20 px-1.5 py-0.5 font-sans text-[10px] font-medium text-rose-300">
                        <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                        Overlap
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {showCleanBanner && (
          <div className="flex items-center gap-2.5 rounded-lg border border-zinc-800 bg-zinc-900/50 p-4 text-sm text-zinc-300">
            <CheckCircle2
              className="h-4 w-4 shrink-0 text-emerald-400"
              aria-hidden="true"
            />
            <span>Working tree is clean. No uncommitted changes.</span>
          </div>
        )}

        {diffState.status === 'loading' && (
          <div
            className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/60 p-4 text-sm text-zinc-300"
            role="status"
          >
            <Loader2
              className="h-4 w-4 animate-spin text-sky-400"
              aria-hidden="true"
            />
            <span>Loading diff preview...</span>
          </div>
        )}

        {diffState.status === 'unavailable' && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-950/20 p-4 text-sm text-amber-200">
            <p className="font-medium">Diff preview unavailable</p>
            <p className="mt-1 text-xs text-amber-300/80">
              {diffState.message}
            </p>
          </div>
        )}

        {diffState.status === 'error' && (
          <div
            className="rounded-lg border border-rose-500/40 bg-rose-950/30 p-4 text-sm text-rose-200"
            role="alert"
          >
            <p className="font-medium">Failed to load diff</p>
            <p className="mt-1 text-xs text-rose-300/80">{diffState.message}</p>
          </div>
        )}

        {diffState.status === 'loaded' && !showCleanBanner && (
          <UnifiedDiffViewer
            diffResponse={diffState.data}
            variant="full"
            tone="zinc"
            baseDir={
              session.isWorktree
                ? session.cwd
                : (session.repoRoot ?? session.cwd)
            }
          />
        )}
      </div>

      <ReviewFeedbackBar
        session={session}
        onSendReply={onSendReply}
        onReplyRecorded={onReplyRecorded}
      />
    </div>
  );
});

/**
 * Full-screen split-pane Review Inbox view showing dirty sessions on the left
 * and an interactive Unified Diff Viewer + Send Back composer on the right.
 */
export function ReviewInboxView({
  diffFetcher,
  onSendReply,
}: ReviewInboxViewProps) {
  const reviewSessions = useDashboardStore(
    useShallow((state) => selectReviewSessions(state.sessions)),
  );
  const selectSession = useDashboardStore((state) => state.selectSession);
  const recordQuickReply = useDashboardStore((state) => state.recordQuickReply);
  const activeSessionId = useDashboardStore((state) => state.reviewSessionId);
  const setActiveSessionId = useDashboardStore(
    (state) => state.selectReviewSession,
  );

  const handleInspectSession = useCallback(
    (sessionId: string) => {
      selectSession(sessionId, 'activity');
    },
    [selectSession],
  );

  const effectiveSession = useMemo(() => {
    if (reviewSessions.length === 0) {
      return null;
    }
    return (
      reviewSessions.find((session) => session.id === activeSessionId) ??
      reviewSessions[0] ??
      null
    );
  }, [reviewSessions, activeSessionId]);

  return (
    <section
      aria-label="Review Inbox"
      className="flex min-h-0 flex-1 flex-col gap-4"
    >
      <div className="shrink-0">
        <h1 className="text-lg font-semibold text-zinc-100">Review Inbox</h1>
        <p className="text-sm text-zinc-400">
          {reviewSessions.length} session(s) with uncommitted changes ready for
          review
        </p>
      </div>

      {effectiveSession === null ? (
        <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/40 p-8 text-center text-sm text-zinc-400">
          No sessions currently have dirty files awaiting review.
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
          <div className="flex min-h-0 flex-col">
            <ReviewSessionList
              sessions={reviewSessions}
              selectedSessionId={effectiveSession.id}
              onSelectSession={setActiveSessionId}
            />
          </div>
          <ReviewSessionDetail
            session={effectiveSession}
            diffFetcher={diffFetcher}
            onSendReply={onSendReply}
            onInspectSession={handleInspectSession}
            onReplyRecorded={recordQuickReply}
          />
        </div>
      )}
    </section>
  );
}
