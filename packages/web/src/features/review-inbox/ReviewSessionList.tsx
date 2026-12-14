import { type SessionState } from '@agy-deck/shared';
import { AlertTriangle, GitBranch, GitFork } from 'lucide-react';
import { StatusBadge } from '../../components/common/StatusBadge.js';

/** Props for {@link ReviewSessionList}. */
export interface ReviewSessionListProps {
  readonly sessions: readonly SessionState[];
  readonly selectedSessionId: string | null;
  readonly onSelectSession: (sessionId: string) => void;
}

function getConflictCount(session: SessionState): number {
  const uniquePeers = new Set(
    session.conflictWithSessionIds.filter((id) => id !== session.id),
  );
  return uniquePeers.size;
}

/**
 * Left-pane list of non-archived sessions with dirty files awaiting review.
 */
export function ReviewSessionList({
  sessions,
  selectedSessionId,
  onSelectSession,
}: ReviewSessionListProps) {
  return (
    <nav
      aria-label="Sessions awaiting review"
      className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1"
    >
      {sessions.map((session) => {
        const isSelected = session.id === selectedSessionId;
        const title = session.title.trim() || session.id;
        const subtitle = session.currentAction || session.cwd;
        const conflictCount = getConflictCount(session);

        return (
          <button
            key={session.id}
            type="button"
            aria-current={isSelected ? 'true' : undefined}
            onClick={() => {
              onSelectSession(session.id);
            }}
            className={`w-full rounded-lg border px-3.5 py-3 text-left transition ${
              isSelected
                ? 'border-sky-500/60 bg-sky-950/30 shadow-sm'
                : 'border-zinc-800 bg-zinc-900/70 hover:border-zinc-700 hover:bg-zinc-900'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-sm font-medium text-zinc-100">
                {title}
              </span>
              <StatusBadge status={session.status} />
            </div>

            <p className="mt-1 truncate text-xs text-zinc-400">{subtitle}</p>

            <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px] text-zinc-400">
              {session.branch !== undefined && (
                <span className="inline-flex items-center gap-1 rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-zinc-300">
                  <GitBranch className="h-3 w-3" aria-hidden="true" />
                  {session.branch}
                </span>
              )}
              {session.isWorktree && (
                <span className="inline-flex items-center gap-1 rounded bg-zinc-800/80 px-1.5 py-0.5 text-zinc-300">
                  <GitFork className="h-3 w-3" aria-hidden="true" />
                  Worktree
                </span>
              )}
              <span className="font-mono text-zinc-300">
                {session.dirtyFiles.length} dirty
              </span>
              {conflictCount > 0 && (
                <span className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-950/40 px-1.5 py-0.5 font-medium text-rose-300">
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  {conflictCount}{' '}
                  {conflictCount === 1 ? 'conflict' : 'conflicts'}
                </span>
              )}
            </div>
          </button>
        );
      })}
    </nav>
  );
}
