import { type SessionState } from '@agy-deck/shared';
import { AlertTriangle, FileCode2, GitBranch, GitFork } from 'lucide-react';
import { useDashboardStore } from '../../store/dashboard-store.js';
import { StatusBadge } from '../common/StatusBadge.js';

/** Props for a Mission Control session card. */
export interface SessionCardProps {
  readonly session: SessionState;
}

/**
 * Displays a single session card in Mission Control. Clicking the card opens
 * the Inspector Drawer to Live Activity; clicking Diff opens Code Diff.
 */
export function SessionCard({ session }: SessionCardProps) {
  const openInspector = useDashboardStore((s) => s.openInspector);
  const displayTitle =
    session.title.trim().length > 0 ? session.title : session.id;
  const conflictCount = session.conflictWithSessionIds.length;

  return (
    <article
      data-testid={`session-card-${session.id}`}
      onClick={() => {
        openInspector(session.id, 'activity');
      }}
      className="cursor-pointer rounded-xl border border-slate-800 bg-slate-900/80 p-4 transition hover:border-slate-700 hover:bg-slate-900"
    >
      <div className="flex items-start justify-between gap-2">
        <h3 className="truncate text-sm font-semibold text-slate-100">
          {displayTitle}
        </h3>
        <StatusBadge status={session.status} />
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
        {session.branch !== undefined && (
          <span className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 font-mono text-slate-300">
            <GitBranch className="h-3 w-3 text-sky-400" aria-hidden="true" />
            {session.branch}
          </span>
        )}
        {session.isWorktree && (
          <span className="inline-flex items-center gap-1 rounded border border-violet-500/40 bg-violet-500/15 px-2 py-0.5 text-violet-300">
            <GitFork className="h-3 w-3" aria-hidden="true" />
            Worktree
          </span>
        )}
        {conflictCount > 0 && (
          <span className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-rose-300">
            <AlertTriangle className="h-3 w-3" aria-hidden="true" />
            {conflictCount} {conflictCount === 1 ? 'conflict' : 'conflicts'}
          </span>
        )}
      </div>

      <p className="mt-2.5 truncate text-xs text-slate-300">
        {session.currentAction || 'Idle'}
      </p>

      <div className="mt-3 flex items-center justify-between gap-3">
        <div className="flex-1">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className={`h-full rounded-full ${
                session.contextUsagePct > 90
                  ? 'bg-rose-500'
                  : session.contextUsagePct > 75
                    ? 'bg-amber-400'
                    : 'bg-sky-500'
              }`}
              style={{
                width: `${String(Math.min(100, Math.max(0, session.contextUsagePct)))}%`,
              }}
            />
          </div>
        </div>

        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            openInspector(session.id, 'diff');
          }}
          className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-xs font-medium text-slate-200 transition hover:bg-slate-700"
        >
          <FileCode2 className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
          Diff
        </button>
      </div>
    </article>
  );
}
