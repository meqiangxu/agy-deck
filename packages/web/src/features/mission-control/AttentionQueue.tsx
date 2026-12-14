import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { useCallback, useEffect, useState } from 'react';
import { ApprovalCard } from './ApprovalCard.js';
import { ErrorSessionCard } from './ErrorSessionCard.js';
import { isEditableKeyboardTarget } from './mission-control-utils.js';

export interface AttentionQueueProps {
  approvals: readonly ApprovalRequest[];
  errorSessions: readonly SessionState[];
  sessionsById: ReadonlyMap<string, SessionState>;
  isModalOpen?: boolean;
  submittingApprovalIds: Readonly<Record<string, boolean>>;
  approvalErrors: Readonly<Record<string, string>>;
  archivingSessionIds: Readonly<Record<string, boolean>>;
  archiveErrors: Readonly<Record<string, string>>;
  onApprove: (id: string) => void;
  onReject: (id: string, reason?: string) => void;
  onSelectSession: (sessionId: string) => void;
  onArchiveSession: (sessionId: string) => void;
}

/** Pinned Attention Queue for pending approvals and errored sessions. */
export function AttentionQueue({
  approvals,
  errorSessions,
  sessionsById,
  isModalOpen = false,
  submittingApprovalIds,
  approvalErrors,
  archivingSessionIds,
  archiveErrors,
  onApprove,
  onReject,
  onSelectSession,
  onArchiveSession,
}: AttentionQueueProps) {
  const [focusedApprovalId, setFocusedApprovalId] = useState<string | null>(
    null,
  );
  const [rejectingApprovalIds, setRejectingApprovalIds] = useState<
    Readonly<Record<string, boolean>>
  >({});

  const effectiveFocusedId =
    focusedApprovalId && approvals.some((item) => item.id === focusedApprovalId)
      ? focusedApprovalId
      : (approvals[0]?.id ?? null);

  const hasOpenRejectForm = approvals.some(
    (item) => rejectingApprovalIds[item.id] === true,
  );
  const isEnterShortcutActive =
    approvals.length > 0 &&
    effectiveFocusedId !== null &&
    !isModalOpen &&
    !hasOpenRejectForm;

  const handleRejectingChange = useCallback(
    (id: string, isRejecting: boolean) => {
      setRejectingApprovalIds((prev) => {
        if (Boolean(prev[id]) === isRejecting) {
          return prev;
        }
        return { ...prev, [id]: isRejecting };
      });
    },
    [],
  );

  const activeFocusedApprovalId = isEnterShortcutActive
    ? effectiveFocusedId
    : null;

  useEffect(() => {
    if (activeFocusedApprovalId === null) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || event.repeat) {
        return;
      }
      if (
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.defaultPrevented
      ) {
        return;
      }
      if (document.querySelector('[aria-modal="true"]') !== null) {
        return;
      }
      if (isEditableKeyboardTarget(event.target)) {
        return;
      }
      if (
        !(event.target instanceof Element) &&
        isEditableKeyboardTarget(document.activeElement)
      ) {
        return;
      }
      if (submittingApprovalIds[activeFocusedApprovalId]) {
        return;
      }
      event.preventDefault();
      onApprove(activeFocusedApprovalId);
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [activeFocusedApprovalId, onApprove, submittingApprovalIds]);

  if (approvals.length === 0 && errorSessions.length === 0) {
    return null;
  }

  return (
    <section
      role="region"
      aria-label="Attention Queue"
      className="sticky top-0 z-20 space-y-3 rounded-xl border border-amber-500/40 bg-slate-950/95 p-4 shadow-lg backdrop-blur"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-bold tracking-wide text-amber-300 uppercase">
            Attention Queue
          </h2>
          {approvals.length > 0 ? (
            <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-xs font-semibold text-amber-200">
              {approvals.length} pending
            </span>
          ) : null}
          {errorSessions.length > 0 ? (
            <span className="rounded-full bg-red-500/20 px-2 py-0.5 text-xs font-semibold text-red-200">
              {errorSessions.length} error
            </span>
          ) : null}
        </div>
        {isEnterShortcutActive ? (
          <p className="text-xs text-slate-400">
            Press <kbd className="rounded bg-slate-800 px-1 py-0.5">Enter</kbd>{' '}
            to approve top request
          </p>
        ) : null}
      </div>

      <div className="space-y-2.5">
        {approvals.map((approval) => (
          <ApprovalCard
            key={approval.id}
            approval={approval}
            session={sessionsById.get(approval.sessionId)}
            isFocused={approval.id === effectiveFocusedId}
            showEnterHint={
              isEnterShortcutActive && approval.id === effectiveFocusedId
            }
            isSubmitting={Boolean(submittingApprovalIds[approval.id])}
            error={approvalErrors[approval.id]}
            onFocusCard={setFocusedApprovalId}
            onSelectSession={onSelectSession}
            onApprove={onApprove}
            onReject={onReject}
            onRejectingChange={handleRejectingChange}
          />
        ))}
        {errorSessions.map((session) => (
          <ErrorSessionCard
            key={session.id}
            session={session}
            isArchiving={Boolean(archivingSessionIds[session.id])}
            error={archiveErrors[session.id]}
            onInspect={onSelectSession}
            onArchive={onArchiveSession}
          />
        ))}
      </div>
    </section>
  );
}
