import { type SessionState } from '@agy-deck/shared';
import { AlertTriangle, Folder, FolderGit2 } from 'lucide-react';
import { useMemo } from 'react';
import {
  type NonGitDirectoryGroup,
  buildRepoWorktreeModel,
  findSessionForDirtyFile,
} from '../../lib/repo-grouping.js';
import {
  type InspectorTab,
  useDashboardStore,
} from '../../store/dashboard-store.js';
import { StatusBadge } from '../common/StatusBadge.js';
import { RepoGroupCard } from './RepoGroupCard.js';

interface NonGitSectionProps {
  readonly groups: readonly NonGitDirectoryGroup[];
  readonly sessionsById: Readonly<Record<string, SessionState>>;
  readonly onOpenSession: (sessionId: string, tab: InspectorTab) => void;
}

function NonGitSection({
  groups,
  sessionsById,
  onOpenSession,
}: NonGitSectionProps) {
  if (groups.length === 0) {
    return null;
  }

  return (
    <section className="space-y-3" data-testid="non-git-section">
      <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
        Non-Git Directories ({groups.length})
      </h3>
      <div className="space-y-3">
        {groups.map((group) => {
          const hasConflicts = group.overlappingFiles.length > 0;
          const summarySession = findSessionForDirtyFile(group.sessions);
          return (
            <div
              key={group.cwd}
              className={`rounded-xl border bg-slate-900/60 p-4 ${
                hasConflicts ? 'border-rose-500/40' : 'border-slate-800'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Folder
                      className="h-4 w-4 shrink-0 text-slate-400"
                      aria-hidden="true"
                    />
                    <span className="text-sm font-semibold text-slate-100">
                      {group.dirName}
                    </span>
                    <span className="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs text-slate-400">
                      Non-Git
                    </span>
                  </div>
                  <p className="mt-0.5 truncate font-mono text-xs text-slate-400">
                    {group.cwd}
                  </p>
                </div>

                {group.dirtyFiles.length > 0 &&
                  summarySession !== undefined && (
                    <button
                      type="button"
                      onClick={() => {
                        onOpenSession(summarySession.id, 'diff');
                      }}
                      className="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs text-slate-200 hover:bg-slate-700"
                    >
                      {group.dirtyFiles.length} dirty{' '}
                      {group.dirtyFiles.length === 1 ? 'file' : 'files'}
                    </button>
                  )}
              </div>

              {hasConflicts && (
                <div className="mt-3 rounded-lg border border-rose-500/40 bg-rose-950/30 p-3">
                  <p className="flex items-center gap-1.5 text-xs font-semibold text-rose-200">
                    <AlertTriangle className="h-3.5 w-3.5 text-rose-400" />
                    Overlapping Dirty Files
                  </p>
                  <ul className="mt-1.5 space-y-1">
                    {group.overlappingFiles.map((overlap) => (
                      <li
                        key={overlap.normalizedKey}
                        className="flex flex-wrap items-center gap-2 text-xs"
                      >
                        <code className="rounded bg-rose-950/80 px-1.5 py-0.5 font-mono text-rose-200">
                          {overlap.displayPath}
                        </code>
                        {overlap.sessionIds.map((sessionId) => {
                          const s = sessionsById[sessionId];
                          const label =
                            s?.title && s.title.length > 0
                              ? s.title
                              : sessionId;
                          return (
                            <button
                              key={sessionId}
                              type="button"
                              onClick={() => {
                                onOpenSession(sessionId, 'diff');
                              }}
                              className="rounded border border-rose-500/40 bg-rose-900/40 px-2 py-0.5 text-xs text-rose-100 hover:bg-rose-800/50"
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

              <div className="mt-3 flex flex-wrap gap-2">
                {group.sessions.map((session) => {
                  const title =
                    session.title.trim().length > 0
                      ? session.title
                      : session.id;
                  return (
                    <div
                      key={session.id}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-200"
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
                          className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-sky-300 hover:bg-slate-700"
                        >
                          Diff
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * Top-level Repos & Worktrees navigation view grouping sessions by `repoRoot`
 * and highlighting cross-session overlapping dirty files.
 */
export function ReposWorktreesView() {
  const sessionsById = useDashboardStore((s) => s.sessions);
  const selectSession = useDashboardStore((s) => s.selectSession);
  const showArchivedSessions = useDashboardStore((s) => s.showArchivedSessions);
  const setShowArchivedSessions = useDashboardStore(
    (s) => s.setShowArchivedSessions,
  );

  const allSessions = useMemo(
    () => Object.values(sessionsById),
    [sessionsById],
  );

  const model = useMemo(
    () =>
      buildRepoWorktreeModel(allSessions, {
        includeArchived: showArchivedSessions,
      }),
    [allSessions, showArchivedSessions],
  );

  const hasVisibleGroups =
    model.repos.length > 0 || model.nonGitGroups.length > 0;

  return (
    <div className="space-y-6" data-testid="repos-worktrees-view">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-100">
            Repos &amp; Worktrees
          </h2>
          <p className="text-xs text-slate-400">
            {model.totalActiveSessions} active{' '}
            {model.totalActiveSessions === 1 ? 'session' : 'sessions'} across{' '}
            {model.repos.length}{' '}
            {model.repos.length === 1 ? 'repository' : 'repositories'}
            {model.totalConflicts > 0
              ? ` • ${String(model.totalConflicts)} overlapping ${model.totalConflicts === 1 ? 'file' : 'files'}`
              : ''}
          </p>
        </div>

        {model.totalArchivedSessions > 0 && (
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={showArchivedSessions}
              onChange={(event) => {
                setShowArchivedSessions(event.target.checked);
              }}
              className="rounded border-slate-700 bg-slate-900 text-sky-500"
            />
            Show archived ({model.totalArchivedSessions})
          </label>
        )}
      </header>

      {!hasVisibleGroups ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-10 text-center">
          <FolderGit2 className="h-8 w-8 text-slate-600" aria-hidden="true" />
          <p className="mt-3 text-sm font-medium text-slate-300">
            No active repositories or sessions
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Start an Antigravity session or load mock data to inspect worktrees
            and dirty file overlaps.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {model.repos.length > 0 && (
            <div className="space-y-4">
              {model.repos.map((repo) => (
                <RepoGroupCard
                  key={repo.repoRoot}
                  repo={repo}
                  sessionsById={sessionsById}
                  onOpenSession={selectSession}
                />
              ))}
            </div>
          )}

          <NonGitSection
            groups={model.nonGitGroups}
            sessionsById={sessionsById}
            onOpenSession={selectSession}
          />
        </div>
      )}
    </div>
  );
}
