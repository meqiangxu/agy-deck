import { type SessionState } from '@agy-deck/shared';
import {
  AlertTriangle,
  CheckCircle2,
  FileCode2,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { normalizeSessionDirtyFileKey } from '../../lib/repo-grouping.js';
import {
  MAX_DIFF_PREVIEW_CHARS,
  MAX_UNTRACKED_PREVIEW_CHARS,
  UnifiedDiffViewer,
} from '../diff/UnifiedDiffViewer.js';
import {
  type SessionDiffFetcher,
  useSessionDiff,
} from '../diff/useSessionDiff.js';

export {
  MAX_DIFF_PREVIEW_CHARS,
  MAX_UNTRACKED_PREVIEW_CHARS,
  type SessionDiffFetcher,
};

/** Props for the Code Diff tab panel. */
export interface CodeDiffTabProps {
  readonly session: SessionState;
  readonly allSessions: readonly SessionState[];
  readonly diffFetcher?: SessionDiffFetcher;
}

/**
 * Displays dirty files with cross-session conflict markers and a diff preview
 * container wired to GET /api/sessions/:id/diff with AbortController support.
 */
export function CodeDiffTab({
  session,
  allSessions,
  diffFetcher,
}: CodeDiffTabProps) {
  const {
    diffState,
    displayedDirtyFiles,
    conflictingKeys,
    showCleanBanner,
    refresh,
  } = useSessionDiff({
    session,
    allSessions,
    diffFetcher,
  });

  return (
    <div className="flex h-full flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          Dirty Files ({displayedDirtyFiles.length})
        </h3>
        <button
          type="button"
          onClick={() => {
            void refresh();
          }}
          disabled={diffState.status === 'loading'}
          className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:bg-slate-700 disabled:opacity-50"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${diffState.status === 'loading' ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          Refresh
        </button>
      </div>

      {showCleanBanner && (
        <div className="flex items-center gap-2.5 rounded-lg border border-slate-800 bg-slate-900/50 p-4 text-sm text-slate-300">
          <CheckCircle2
            className="h-4 w-4 shrink-0 text-emerald-400"
            aria-hidden="true"
          />
          <span>Working tree is clean. No uncommitted changes.</span>
        </div>
      )}

      {displayedDirtyFiles.length > 0 && (
        <ul className="space-y-1.5" data-testid="dirty-files-list">
          {displayedDirtyFiles.map((file) => {
            const key = normalizeSessionDirtyFileKey(session, file);
            const hasConflict = conflictingKeys.has(key);
            return (
              <li
                key={file}
                className={`flex items-center justify-between gap-2 rounded border px-3 py-1.5 font-mono text-xs ${
                  hasConflict
                    ? 'border-rose-500/40 bg-rose-950/30 text-rose-200'
                    : 'border-slate-800 bg-slate-900/60 text-slate-300'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2 truncate">
                  <FileCode2
                    className="h-3.5 w-3.5 shrink-0 text-slate-400"
                    aria-hidden="true"
                  />
                  <span className="truncate">{file}</span>
                </span>
                {hasConflict && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded bg-rose-500/20 px-1.5 py-0.5 text-[11px] font-sans font-medium text-rose-300">
                    <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                    Overlap
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {diffState.status === 'loading' && (
        <div
          className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/60 p-4 text-sm text-slate-300"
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
          <p className="mt-1 text-xs text-amber-300/80">{diffState.message}</p>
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
          variant="compact"
          baseDir={
            session.isWorktree ? session.cwd : (session.repoRoot ?? session.cwd)
          }
        />
      )}
    </div>
  );
}
