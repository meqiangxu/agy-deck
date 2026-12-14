import { type SessionState } from '@agy-deck/shared';
import { memo, useMemo } from 'react';
import { SessionCard } from './SessionCard.js';
import {
  type MissionControlGroupBy,
  type SessionGroup,
  groupSessionsByRepo,
  groupSessionsByStatus,
  resolveConflictPeerTitles,
} from './mission-control-utils.js';

export interface SessionBoardProps {
  sessions: readonly SessionState[];
  sessionsById: ReadonlyMap<string, SessionState>;
  groupBy: MissionControlGroupBy;
  showArchived: boolean;
  selectedSessionId: string | null;
  archivingSessionIds: Readonly<Record<string, boolean>>;
  archiveErrors: Readonly<Record<string, string>>;
  onGroupByChange: (mode: MissionControlGroupBy) => void;
  onShowArchivedChange: (show: boolean) => void;
  onSelectSession: (sessionId: string) => void;
  onOpenDiff: (sessionId: string) => void;
  onHandoffSession: (sessionId: string) => void;
  onArchiveSession: (sessionId: string) => void;
}

const EMPTY_CONFLICT_TITLES: readonly string[] = [];

/** Renders the Session Board grouped by status swimlanes or repository. */
export const SessionBoard = memo(function SessionBoard({
  sessions,
  sessionsById,
  groupBy,
  showArchived,
  selectedSessionId,
  archivingSessionIds,
  archiveErrors,
  onGroupByChange,
  onShowArchivedChange,
  onSelectSession,
  onOpenDiff,
  onHandoffSession,
  onArchiveSession,
}: SessionBoardProps) {
  const archivedCount = useMemo(
    () => sessions.filter((session) => session.status === 'archived').length,
    [sessions],
  );
  const activeCount = sessions.length - archivedCount;
  const visibleCount = showArchived ? sessions.length : activeCount;
  const groups: SessionGroup[] = useMemo(
    () =>
      groupBy === 'status'
        ? groupSessionsByStatus(sessions, showArchived)
        : groupSessionsByRepo(sessions, showArchived),
    [groupBy, sessions, showArchived],
  );

  const { primaryStatusGroups, archivedGroup } = useMemo(() => {
    if (groupBy !== 'status') {
      return {
        primaryStatusGroups: [] as SessionGroup[],
        archivedGroup: undefined,
      };
    }
    return {
      primaryStatusGroups: groups.filter((group) => group.id !== 'archived'),
      archivedGroup: groups.find((group) => group.id === 'archived'),
    };
  }, [groupBy, groups]);

  const conflictTitlesBySessionId = useMemo(() => {
    const map = new Map<string, readonly string[]>();
    for (const session of sessions) {
      if (session.conflictWithSessionIds.length > 0) {
        map.set(session.id, resolveConflictPeerTitles(session, sessionsById));
      }
    }
    return map;
  }, [sessions, sessionsById]);

  const renderGroupCardList = (group: SessionGroup) => {
    if (group.sessions.length === 0) {
      return (
        <p className="rounded-lg border border-dashed border-slate-800 px-3 py-6 text-center text-xs text-slate-500">
          No sessions in {group.label}
        </p>
      );
    }

    return (
      <div className="space-y-2.5">
        {group.sessions.map((session) => (
          <SessionCard
            key={session.id}
            session={session}
            conflictTitles={
              conflictTitlesBySessionId.get(session.id) ?? EMPTY_CONFLICT_TITLES
            }
            isSelected={session.id === selectedSessionId}
            isArchiving={Boolean(archivingSessionIds[session.id])}
            archiveError={archiveErrors[session.id]}
            onSelect={onSelectSession}
            onOpenDiff={onOpenDiff}
            onHandoff={onHandoffSession}
            onArchive={onArchiveSession}
          />
        ))}
      </div>
    );
  };

  return (
    <section aria-label="Session Board" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-bold tracking-wide text-slate-200 uppercase">
            Session Board
          </h2>
          <span className="rounded-full bg-slate-800 px-2 py-0.5 text-xs text-slate-300">
            {visibleCount}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Group sessions by"
            className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-0.5"
          >
            <button
              type="button"
              aria-pressed={groupBy === 'status'}
              onClick={() => {
                onGroupByChange('status');
              }}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                groupBy === 'status'
                  ? 'bg-sky-600 text-white'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              Status
            </button>
            <button
              type="button"
              aria-pressed={groupBy === 'repo'}
              onClick={() => {
                onGroupByChange('repo');
              }}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                groupBy === 'repo'
                  ? 'bg-sky-600 text-white'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              Repo
            </button>
          </div>

          <button
            type="button"
            aria-pressed={showArchived}
            onClick={() => {
              onShowArchivedChange(!showArchived);
            }}
            className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
              showArchived
                ? 'border-sky-500/60 bg-sky-950/50 text-sky-200'
                : 'border-slate-800 bg-slate-900 text-slate-300 hover:text-white'
            }`}
          >
            Show Archived ({archivedCount})
          </button>
        </div>
      </div>

      {sessions.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-8 text-center">
          <p className="text-sm font-medium text-slate-300">
            No active Antigravity sessions
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Start an agy CLI session or spawn one to see live status here.
          </p>
        </div>
      ) : visibleCount === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-8 text-center">
          <p className="text-sm font-medium text-slate-300">
            All sessions are archived
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Enable Show Archived to inspect archived sessions.
          </p>
        </div>
      ) : groupBy === 'status' ? (
        <div className="space-y-6">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            {primaryStatusGroups.map((group) => (
              <div
                key={group.id}
                data-testid={`lane-${group.id}`}
                className="space-y-3 rounded-xl border border-slate-800/80 bg-slate-950/60 p-3"
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold tracking-wider text-slate-300 uppercase">
                    {group.label}
                  </h3>
                  <span className="rounded-full bg-slate-800 px-2 py-0.5 text-xs text-slate-300">
                    {group.sessions.length}
                  </span>
                </div>
                {renderGroupCardList(group)}
              </div>
            ))}
          </div>

          {archivedGroup ? (
            <div
              data-testid="lane-archived"
              className="space-y-3 rounded-xl border border-slate-800/80 bg-slate-950/60 p-3"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold tracking-wider text-slate-400 uppercase">
                  {archivedGroup.label}
                </h3>
                <span className="rounded-full bg-slate-800 px-2 py-0.5 text-xs text-slate-400">
                  {archivedGroup.sessions.length}
                </span>
              </div>
              {renderGroupCardList(archivedGroup)}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="space-y-4">
          {groups.map((group) => (
            <div
              key={group.id}
              data-testid={`repo-group-${group.id}`}
              className="space-y-3 rounded-xl border border-slate-800/80 bg-slate-950/60 p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="truncate text-sm font-semibold text-slate-200">
                    {group.label}
                  </h3>
                  {group.subtitle ? (
                    <p className="truncate font-mono text-[11px] text-slate-500">
                      {group.subtitle}
                    </p>
                  ) : null}
                </div>
                <span className="rounded-full bg-slate-800 px-2 py-0.5 text-xs text-slate-300">
                  {group.sessions.length}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                {group.sessions.map((session) => (
                  <SessionCard
                    key={session.id}
                    session={session}
                    conflictTitles={
                      conflictTitlesBySessionId.get(session.id) ??
                      EMPTY_CONFLICT_TITLES
                    }
                    isSelected={session.id === selectedSessionId}
                    isArchiving={Boolean(archivingSessionIds[session.id])}
                    archiveError={archiveErrors[session.id]}
                    onSelect={onSelectSession}
                    onOpenDiff={onOpenDiff}
                    onHandoff={onHandoffSession}
                    onArchive={onArchiveSession}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
});
