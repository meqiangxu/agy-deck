import { type SessionState } from '@agy-deck/shared';
import { AlertTriangle, FolderGit2, GitBranch, GitFork, X } from 'lucide-react';
import { getContextUsageLevel } from '../../features/mission-control/mission-control-utils.js';
import { getUniqueConflictCount } from '../../lib/repo-grouping.js';
import { StatusBadge } from '../common/StatusBadge.js';

/** Props for the Inspector Drawer header. */
export interface InspectorHeaderProps {
  readonly session: SessionState;
  readonly parentSession?: SessionState;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onHandoff?: (sessionId: string) => void;
  readonly onClose: () => void;
}

/**
 * Renders session metadata in the Inspector Drawer header, including status,
 * Git branch/worktree badges, cwd, conflict count, and parent lineage link.
 */
export function InspectorHeader({
  session,
  parentSession,
  onSelectSession,
  onHandoff,
  onClose,
}: InspectorHeaderProps) {
  const displayTitle =
    session.title.trim().length > 0 ? session.title : session.id;
  const conflictCount = getUniqueConflictCount(session);
  const parentId = session.parentSessionId;
  const canNavigateToParent =
    parentId !== undefined &&
    parentId !== session.id &&
    parentSession !== undefined;
  const isCriticalContext =
    getContextUsageLevel(session.contextUsagePct) === 'critical';

  return (
    <header className="border-b border-slate-800 bg-slate-900/90 px-5 py-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-base font-semibold text-slate-100">
              {displayTitle}
            </h2>
            <StatusBadge status={session.status} />
            {conflictCount > 0 && (
              <span
                className="inline-flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-xs font-medium text-rose-300"
                data-testid="inspector-conflict-badge"
              >
                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                {conflictCount} {conflictCount === 1 ? 'conflict' : 'conflicts'}
              </span>
            )}
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-300">
            {session.repoRoot !== undefined ? (
              <>
                {session.branch !== undefined && (
                  <span className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 font-mono text-slate-200">
                    <GitBranch className="h-3 w-3 text-sky-400" />
                    {session.branch}
                  </span>
                )}
                {session.isWorktree && (
                  <span className="inline-flex items-center gap-1 rounded border border-violet-500/40 bg-violet-500/15 px-2 py-0.5 font-medium text-violet-300">
                    <GitFork className="h-3 w-3" aria-hidden="true" />
                    Worktree
                  </span>
                )}
              </>
            ) : (
              <span className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-slate-400">
                <FolderGit2 className="h-3 w-3" aria-hidden="true" />
                Non-Git
              </span>
            )}

            {parentId !== undefined &&
              (canNavigateToParent ? (
                <button
                  type="button"
                  onClick={() => {
                    onSelectSession(parentId);
                  }}
                  className="inline-flex items-center gap-1 rounded border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-sky-300 transition hover:bg-sky-500/20"
                  title={`Open parent session ${parentId}`}
                >
                  Parent: {parentSession.title || parentId}
                </button>
              ) : (
                <span
                  className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800/70 px-2 py-0.5 text-slate-400"
                  title={`Parent session ${parentId} is not active`}
                >
                  Parent: {parentId}
                </span>
              ))}
          </div>

          <p
            className="mt-2 truncate font-mono text-xs text-slate-400"
            title={session.cwd}
          >
            {session.cwd}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {onHandoff !== undefined && (
            <button
              type="button"
              onClick={() => {
                onHandoff(session.id);
              }}
              data-highlighted={isCriticalContext ? 'true' : 'false'}
              className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition ${
                isCriticalContext
                  ? 'border-rose-500/60 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                  : 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
              }`}
            >
              <GitFork className="h-3.5 w-3.5" aria-hidden="true" />
              Handoff
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close inspector"
            className="rounded-md p-1.5 text-slate-400 transition hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>
  );
}
