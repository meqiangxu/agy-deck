import { type SessionState } from '@agy-deck/shared';
import {
  AlertTriangle,
  FileCode2,
  FolderGit2,
  GitBranch,
  GitFork,
} from 'lucide-react';
import { memo, useMemo } from 'react';
import {
  type RepoGroup,
  type WorktreeGroup,
  normalizeSessionDirtyFileKey,
} from '../../lib/repo-grouping.js';
import { type InspectorTab } from '../../store/dashboard-store.js';
import { StatusBadge } from '../common/StatusBadge.js';

/** Props for a single Git repository card in Repos & Worktrees view. */
export interface RepoGroupCardProps {
  readonly repo: RepoGroup;
  readonly sessionsById: Readonly<Record<string, SessionState>>;
  readonly onOpenSession: (sessionId: string, tab: InspectorTab) => void;
}

interface WorktreeRowProps {
  readonly repoRoot: string;
  readonly worktree: WorktreeGroup;
  readonly onOpenSession: (sessionId: string, tab: InspectorTab) => void;
}

const WorktreeRow = memo(function WorktreeRow({
  repoRoot,
  worktree,
  onOpenSession,
}: WorktreeRowProps) {
  const { summarySession, dirtyFileEntries } = useMemo(() => {
    const overlapLookup = new Set(worktree.overlappingKeys);
    const orderedSessions = [
      ...worktree.sessions.filter((s) => s.status !== 'archived'),
      ...worktree.sessions.filter((s) => s.status === 'archived'),
    ];
    const ownerByNormalizedFile = new Map<string, SessionState>();
    for (const session of orderedSessions) {
      for (const dirtyFile of session.dirtyFiles) {
        const normalized = dirtyFile.trim().replace(/\\/g, '/');
        if (!ownerByNormalizedFile.has(normalized)) {
          ownerByNormalizedFile.set(normalized, session);
        }
      }
    }
    const fallbackSession =
      orderedSessions.find((s) =>
        s.dirtyFiles.some((f) => f.trim().length > 0),
      ) ?? orderedSessions[0];

    const entries = worktree.dirtyFiles.map((file) => {
      const key = normalizeSessionDirtyFileKey(
        { cwd: worktree.cwd, repoRoot },
        file,
      );
      const normalizedFile = file.trim().replace(/\\/g, '/');
      return {
        file,
        isOverlapping: overlapLookup.has(key),
        ownerSession:
          ownerByNormalizedFile.get(normalizedFile) ?? fallbackSession,
      };
    });

    return {
      summarySession: fallbackSession,
      dirtyFileEntries: entries,
    };
  }, [
    repoRoot,
    worktree.cwd,
    worktree.dirtyFiles,
    worktree.overlappingKeys,
    worktree.sessions,
  ]);

  return (
    <div
      className="rounded-lg border border-slate-800 bg-slate-950/60 p-3.5"
      data-testid="worktree-row"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {worktree.isWorktree ? (
            <span className="inline-flex items-center gap-1 rounded border border-violet-500/40 bg-violet-500/15 px-2 py-0.5 text-xs font-medium text-violet-300">
              <GitFork className="h-3 w-3" aria-hidden="true" />
              Worktree
            </span>
          ) : (
            <span className="inline-flex items-center rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs font-medium text-slate-300">
              Main
            </span>
          )}

          {worktree.branch !== undefined && (
            <span className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800/80 px-2 py-0.5 font-mono text-xs text-sky-300">
              <GitBranch className="h-3 w-3" aria-hidden="true" />
              {worktree.branch}
            </span>
          )}

          <span
            className="font-mono text-xs text-slate-400"
            title={worktree.cwd}
          >
            {worktree.cwd}
          </span>
        </div>

        {worktree.dirtyFiles.length > 0 && summarySession !== undefined && (
          <button
            type="button"
            onClick={() => {
              onOpenSession(summarySession.id, 'diff');
            }}
            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs font-medium text-slate-200 transition hover:bg-slate-700"
          >
            <FileCode2 className="h-3 w-3 text-amber-400" aria-hidden="true" />
            {worktree.dirtyFiles.length} dirty{' '}
            {worktree.dirtyFiles.length === 1 ? 'file' : 'files'}
          </button>
        )}
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        {worktree.sessions.map((session) => {
          const isArchived = session.status === 'archived';
          const title =
            session.title.trim().length > 0 ? session.title : session.id;
          return (
            <div
              key={session.id}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs ${
                isArchived
                  ? 'border-zinc-700/60 bg-zinc-900/40 text-zinc-400 opacity-75'
                  : 'border-slate-700 bg-slate-900 text-slate-200'
              }`}
            >
              <button
                type="button"
                onClick={() => {
                  onOpenSession(session.id, 'activity');
                }}
                className="font-medium hover:text-sky-300 hover:underline"
              >
                {title}
              </button>
              <StatusBadge status={session.status} />
              {session.dirtyFiles.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenSession(session.id, 'diff');
                  }}
                  aria-label={`View diff for ${title}`}
                  className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-sky-300 hover:bg-slate-700"
                >
                  Diff
                </button>
              )}
            </div>
          );
        })}
      </div>

      {dirtyFileEntries.length > 0 && (
        <ul className="mt-2.5 flex flex-wrap gap-1.5">
          {dirtyFileEntries.map(({ file, isOverlapping, ownerSession }) => {
            return (
              <li key={file}>
                <button
                  type="button"
                  onClick={() => {
                    if (ownerSession !== undefined) {
                      onOpenSession(ownerSession.id, 'diff');
                    }
                  }}
                  className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px] transition ${
                    isOverlapping
                      ? 'border-rose-500/50 bg-rose-950/50 text-rose-200 hover:bg-rose-900/50'
                      : 'border-slate-800 bg-slate-900/70 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {isOverlapping && (
                    <AlertTriangle
                      className="h-3 w-3 text-rose-400"
                      aria-hidden="true"
                    />
                  )}
                  {file}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
});

/**
 * Displays a Git repository group card with worktree rows, dirty file counts,
 * and an Overlapping Dirty Files conflict banner when sessions collide.
 */
export const RepoGroupCard = memo(function RepoGroupCard({
  repo,
  sessionsById,
  onOpenSession,
}: RepoGroupCardProps) {
  const hasConflicts = repo.overlappingFiles.length > 0;

  return (
    <section
      className={`rounded-xl border bg-slate-900/70 p-4 ${
        hasConflicts ? 'border-rose-500/40' : 'border-slate-800'
      }`}
      data-testid="repo-group-card"
    >
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <FolderGit2
              className="h-4 w-4 shrink-0 text-sky-400"
              aria-hidden="true"
            />
            <h3 className="truncate text-sm font-semibold text-slate-100">
              {repo.repoName}
            </h3>
            {hasConflicts && (
              <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-xs font-medium text-rose-300">
                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                {repo.overlappingFiles.length} overlapping{' '}
                {repo.overlappingFiles.length === 1 ? 'file' : 'files'}
              </span>
            )}
          </div>
          <p className="mt-0.5 truncate font-mono text-xs text-slate-400">
            {repo.repoRoot}
          </p>
        </div>

        <div className="flex items-center gap-3 text-xs text-slate-400">
          <span>
            {repo.worktrees.length}{' '}
            {repo.worktrees.length === 1 ? 'worktree' : 'worktrees'}
          </span>
          <span>
            {repo.totalSessions}{' '}
            {repo.totalSessions === 1 ? 'session' : 'sessions'}
          </span>
          <span>
            {repo.totalDirtyFiles} dirty{' '}
            {repo.totalDirtyFiles === 1 ? 'file' : 'files'}
          </span>
        </div>
      </header>

      {hasConflicts && (
        <div
          className="mt-3 rounded-lg border border-rose-500/40 bg-rose-950/30 p-3"
          data-testid="overlapping-files-banner"
        >
          <p className="flex items-center gap-1.5 text-xs font-semibold text-rose-200">
            <AlertTriangle className="h-3.5 w-3.5 text-rose-400" />
            Overlapping Dirty Files
          </p>
          <ul className="mt-2 space-y-1.5">
            {repo.overlappingFiles.map((overlap) => (
              <li
                key={overlap.normalizedKey}
                className="flex flex-wrap items-center gap-2 text-xs"
              >
                <code className="rounded bg-rose-950/80 px-1.5 py-0.5 font-mono text-rose-200">
                  {overlap.displayPath}
                </code>
                <span className="text-rose-300/80">edited by:</span>
                {overlap.sessionIds.map((sessionId) => {
                  const session = sessionsById[sessionId];
                  const label =
                    session?.title && session.title.length > 0
                      ? session.title
                      : sessionId;
                  return (
                    <button
                      key={sessionId}
                      type="button"
                      onClick={() => {
                        onOpenSession(sessionId, 'diff');
                      }}
                      className="rounded border border-rose-500/40 bg-rose-900/40 px-2 py-0.5 text-xs font-medium text-rose-100 hover:bg-rose-800/50"
                    >
                      {label}
                    </button>
                  );
                })}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-3 space-y-2.5">
        {repo.worktrees.map((worktree) => (
          <WorktreeRow
            key={worktree.cwd}
            repoRoot={repo.repoRoot}
            worktree={worktree}
            onOpenSession={onOpenSession}
          />
        ))}
      </div>
    </section>
  );
});
