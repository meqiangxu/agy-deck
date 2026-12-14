import { type SessionState } from '@agy-deck/shared';
import { useCallback, useMemo } from 'react';
import { useDashboardStore } from '../../store/dashboard-store.js';
import { selectPendingApprovals } from '../../store/selectors.js';
import { AttentionQueue } from './AttentionQueue.js';
import { SessionBoard } from './SessionBoard.js';
import { getErrorSessions } from './mission-control-utils.js';

/** Connects the Mission Control Attention Queue and Session Board to store. */
export function MissionControlView() {
  const sessionsRecord = useDashboardStore((state) => state.sessions);
  const approvalsRecord = useDashboardStore((state) => state.approvals);
  const selectedSessionId = useDashboardStore(
    (state) => state.selectedSessionId,
  );
  const isNewSessionModalOpen = useDashboardStore(
    (state) => state.isNewSessionModalOpen,
  );
  const missionControlGroupBy = useDashboardStore(
    (state) => state.missionControlGroupBy,
  );
  const showArchivedSessions = useDashboardStore(
    (state) => state.showArchivedSessions,
  );
  const submittingApprovalIds = useDashboardStore(
    (state) => state.submittingApprovalIds,
  );
  const approvalErrors = useDashboardStore((state) => state.approvalErrors);
  const archivingSessionIds = useDashboardStore(
    (state) => state.archivingSessionIds,
  );
  const archiveErrors = useDashboardStore((state) => state.archiveErrors);
  const handoffSessionId = useDashboardStore((state) => state.handoffSessionId);

  const selectSession = useDashboardStore((state) => state.selectSession);
  const setMissionControlGroupBy = useDashboardStore(
    (state) => state.setMissionControlGroupBy,
  );
  const setShowArchivedSessions = useDashboardStore(
    (state) => state.setShowArchivedSessions,
  );
  const decideApproval = useDashboardStore((state) => state.decideApproval);
  const archiveSession = useDashboardStore((state) => state.archiveSession);
  const openHandoff = useDashboardStore((state) => state.openHandoff);
  const closeHandoff = useDashboardStore((state) => state.closeHandoff);

  const sessions = useMemo(
    () => Object.values(sessionsRecord),
    [sessionsRecord],
  );

  const sessionsById = useMemo(
    () =>
      new Map<string, SessionState>(
        sessions.map((session) => [session.id, session]),
      ),
    [sessions],
  );

  const pendingApprovals = useMemo(
    () => selectPendingApprovals(approvalsRecord),
    [approvalsRecord],
  );

  const errorSessions = useMemo(() => getErrorSessions(sessions), [sessions]);

  const handleApprove = useCallback(
    (id: string) => {
      void decideApproval(id, { decision: 'allow' });
    },
    [decideApproval],
  );

  const handleReject = useCallback(
    (id: string, reason?: string) => {
      void decideApproval(id, {
        decision: 'deny',
        ...(reason !== undefined ? { reason } : {}),
      });
    },
    [decideApproval],
  );

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      selectSession(sessionId, 'activity');
    },
    [selectSession],
  );

  const handleOpenDiff = useCallback(
    (sessionId: string) => {
      selectSession(sessionId, 'diff');
    },
    [selectSession],
  );

  const handleArchiveSession = useCallback(
    (sessionId: string) => {
      void archiveSession(sessionId);
    },
    [archiveSession],
  );

  const handoffTitle = (() => {
    if (handoffSessionId === null) {
      return '';
    }
    const raw = sessionsById.get(handoffSessionId)?.title.trim();
    return raw && raw.length > 0 ? raw : handoffSessionId;
  })();

  return (
    <div className="space-y-6">
      <AttentionQueue
        approvals={pendingApprovals}
        errorSessions={errorSessions}
        sessionsById={sessionsById}
        isModalOpen={isNewSessionModalOpen}
        submittingApprovalIds={submittingApprovalIds}
        approvalErrors={approvalErrors}
        archivingSessionIds={archivingSessionIds}
        archiveErrors={archiveErrors}
        onApprove={handleApprove}
        onReject={handleReject}
        onSelectSession={handleSelectSession}
        onArchiveSession={handleArchiveSession}
      />

      {handoffSessionId !== null ? (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-lg border border-sky-500/40 bg-sky-950/40 px-4 py-2.5 text-xs text-sky-200"
        >
          <span>
            Handoff requested for session{' '}
            <strong className="font-semibold">{handoffTitle}</strong>.
          </span>
          <button
            type="button"
            onClick={closeHandoff}
            className="rounded border border-sky-500/40 px-2 py-0.5 text-xs hover:bg-sky-900/50"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      <SessionBoard
        sessions={sessions}
        sessionsById={sessionsById}
        groupBy={missionControlGroupBy}
        showArchived={showArchivedSessions}
        selectedSessionId={selectedSessionId}
        archivingSessionIds={archivingSessionIds}
        archiveErrors={archiveErrors}
        onGroupByChange={setMissionControlGroupBy}
        onShowArchivedChange={setShowArchivedSessions}
        onSelectSession={handleSelectSession}
        onOpenDiff={handleOpenDiff}
        onHandoffSession={openHandoff}
        onArchiveSession={handleArchiveSession}
      />
    </div>
  );
}
