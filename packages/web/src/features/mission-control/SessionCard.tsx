import { type SessionState, type SessionStatus } from '@agy-deck/shared';
import { memo } from 'react';
import { ContextUsageBar } from './ContextUsageBar.js';
import { getContextUsageLevel } from './mission-control-utils.js';

export interface SessionCardProps {
  session: SessionState;
  conflictTitles: readonly string[];
  isSelected: boolean;
  isArchiving: boolean;
  archiveError?: string;
  onSelect: (sessionId: string) => void;
  onOpenDiff: (sessionId: string) => void;
  onHandoff: (sessionId: string) => void;
  onArchive: (sessionId: string) => void;
}

function getStatusBadge(status: SessionStatus): {
  label: string;
  classes: string;
} {
  switch (status) {
    case 'running':
      return {
        label: 'Running',
        classes: 'bg-emerald-500/20 text-emerald-300',
      };
    case 'blocked':
      return {
        label: 'Blocked',
        classes: 'bg-amber-500/20 text-amber-300',
      };
    case 'error':
      return {
        label: 'Error',
        classes: 'bg-red-500/20 text-red-300',
      };
    case 'idle':
      return {
        label: 'Idle',
        classes: 'bg-slate-700/80 text-slate-300',
      };
    case 'done':
      return {
        label: 'Done',
        classes: 'bg-sky-500/20 text-sky-300',
      };
    case 'archived':
      return {
        label: 'Archived',
        classes: 'bg-slate-800 text-slate-400',
      };
  }
}

/**
 * Renders a session card with status, conflict warnings, context, and
 * actions.
 */
export const SessionCard = memo(function SessionCard({
  session,
  conflictTitles,
  isSelected,
  isArchiving,
  archiveError,
  onSelect,
  onOpenDiff,
  onHandoff,
  onArchive,
}: SessionCardProps) {
  const title = session.title.trim() || session.id;
  const actionText = session.currentAction.trim() || 'No active action';
  const statusBadge = getStatusBadge(session.status);
  const isCritical =
    getContextUsageLevel(session.contextUsagePct) === 'critical';
  const conflictSummary = conflictTitles.join(', ');

  return (
    <article
      data-testid={`session-card-${session.id}`}
      data-selected={isSelected}
      onClick={() => {
        onSelect(session.id);
      }}
      className={`cursor-pointer space-y-3 rounded-lg border p-3.5 transition-colors ${
        isSelected
          ? 'border-sky-400 bg-slate-900 shadow-md shadow-sky-950/40'
          : 'border-slate-800 bg-slate-900/75 hover:border-slate-700'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onSelect(session.id);
          }}
          className="min-w-0 truncate text-left text-sm font-semibold text-slate-100 hover:text-sky-300"
        >
          {title}
        </button>
        <span
          className={`shrink-0 rounded px-2 py-0.5 text-[11px] font-semibold ${statusBadge.classes}`}
        >
          {statusBadge.label}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {session.branch ? (
          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[11px] text-slate-300">
            {session.branch}
          </span>
        ) : null}
        {session.isWorktree ? (
          <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 text-[11px] font-medium text-indigo-300">
            Worktree
          </span>
        ) : null}
        {conflictTitles.length > 0 ? (
          <span
            data-testid="conflict-badge"
            title={`Conflicts with: ${conflictSummary}`}
            className="rounded border border-red-500/50 bg-red-950/60 px-1.5 py-0.5 text-[11px] font-semibold text-red-300"
          >
            Conflict ({conflictTitles.length}): {conflictSummary}
          </span>
        ) : null}
      </div>

      <div className="space-y-1">
        <p className="line-clamp-2 text-xs text-slate-300">{actionText}</p>
        {session.dirtyFiles.length > 0 ? (
          <p className="text-[11px] text-slate-400">
            {session.dirtyFiles.length} dirty{' '}
            {session.dirtyFiles.length === 1 ? 'file' : 'files'}
          </p>
        ) : null}
      </div>

      <ContextUsageBar
        contextUsagePct={session.contextUsagePct}
        tokenCount={session.tokenCount}
      />

      <div className="flex flex-wrap items-center justify-end gap-1.5 pt-1">
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onOpenDiff(session.id);
          }}
          className="rounded border border-slate-700 bg-slate-800/80 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700"
        >
          Diff
        </button>
        <button
          type="button"
          data-highlighted={isCritical}
          onClick={(event) => {
            event.stopPropagation();
            onHandoff(session.id);
          }}
          className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${
            isCritical
              ? 'border border-red-400 bg-red-600 text-white hover:bg-red-500'
              : 'border border-slate-700 bg-slate-800/80 text-slate-200 hover:bg-slate-700'
          }`}
        >
          Handoff
        </button>
        <button
          type="button"
          disabled={session.status === 'archived' || isArchiving}
          onClick={(event) => {
            event.stopPropagation();
            onArchive(session.id);
          }}
          className="rounded border border-slate-700 bg-slate-800/80 px-2.5 py-1 text-xs font-medium text-slate-300 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Archive
        </button>
      </div>

      {archiveError ? (
        <p role="alert" className="text-xs text-red-300">
          {archiveError}
        </p>
      ) : null}
    </article>
  );
});
