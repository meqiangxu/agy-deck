import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import {
  type KeyboardEvent,
  type SubmitEvent,
  memo,
  useMemo,
  useState,
} from 'react';
import { formatToolInput } from '../../lib/tool-input.js';

export interface ApprovalCardProps {
  approval: ApprovalRequest;
  session?: SessionState;
  isFocused: boolean;
  showEnterHint?: boolean;
  isSubmitting: boolean;
  error?: string;
  onFocusCard: (id: string) => void;
  onSelectSession: (sessionId: string) => void;
  onApprove: (id: string) => void;
  onReject: (id: string, reason?: string) => void;
  onRejectingChange?: (id: string, isRejecting: boolean) => void;
}

/** Renders a pending tool approval card with Approve and inline Reject. */
export const ApprovalCard = memo(function ApprovalCard({
  approval,
  session,
  isFocused,
  showEnterHint,
  isSubmitting,
  error,
  onFocusCard,
  onSelectSession,
  onApprove,
  onReject,
  onRejectingChange,
}: ApprovalCardProps) {
  const [isRejecting, setIsRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const { primaryCommand, formattedJson } = useMemo(
    () => formatToolInput(approval.toolInput),
    [approval.toolInput],
  );
  const trimmedTitle = session?.title.trim();
  const sessionTitle =
    trimmedTitle && trimmedTitle.length > 0 ? trimmedTitle : approval.sessionId;
  const shouldShowEnterBadge = (showEnterHint ?? isFocused) && !isRejecting;

  const updateRejecting = (next: boolean) => {
    setIsRejecting(next);
    onRejectingChange?.(approval.id, next);
  };

  const handleRejectSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) {
      return;
    }
    const trimmed = rejectReason.trim();
    onReject(approval.id, trimmed.length > 0 ? trimmed : undefined);
  };

  const handleRejectFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    updateRejecting(false);
  };

  return (
    <article
      data-testid={`approval-card-${approval.id}`}
      data-focused={isFocused}
      onClick={() => {
        onFocusCard(approval.id);
      }}
      className={`rounded-lg border p-4 shadow-sm transition-colors ${
        isFocused
          ? 'border-amber-400/80 bg-slate-900/95'
          : 'border-amber-500/40 bg-slate-900/80'
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded bg-amber-500/20 px-2 py-0.5 font-mono text-xs font-semibold text-amber-300">
              {approval.toolName}
            </span>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onSelectSession(approval.sessionId);
              }}
              className="truncate text-left text-sm font-semibold text-slate-100 hover:text-sky-300 hover:underline"
            >
              {sessionTitle}
            </button>
          </div>
          <p className="truncate font-mono text-xs text-slate-400">
            {approval.cwd}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={(event) => {
              event.stopPropagation();
              onApprove(approval.id);
            }}
            className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span>Approve</span>
            {shouldShowEnterBadge ? (
              <kbd className="rounded bg-emerald-700/80 px-1 py-0.5 font-mono text-[10px] text-emerald-100">
                Enter
              </kbd>
            ) : null}
          </button>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={(event) => {
              event.stopPropagation();
              updateRejecting(!isRejecting);
            }}
            className="rounded-md border border-red-500/50 bg-red-950/40 px-3 py-1.5 text-xs font-semibold text-red-200 hover:bg-red-900/50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Reject
          </button>
        </div>
      </div>

      {primaryCommand !== undefined ? (
        <pre className="mt-3 max-h-60 overflow-auto rounded border border-slate-800 bg-slate-950 p-2.5 font-mono text-xs text-slate-100 whitespace-pre-wrap break-all">
          <code>{primaryCommand}</code>
        </pre>
      ) : null}

      {formattedJson !== undefined ? (
        <pre className="mt-2 max-h-60 overflow-auto rounded border border-slate-800 bg-slate-950 p-2.5 font-mono text-xs text-slate-300 whitespace-pre-wrap break-all">
          <code>{formattedJson}</code>
        </pre>
      ) : null}

      {error ? (
        <p
          role="alert"
          className="mt-2 rounded border border-red-500/40 bg-red-950/50 px-2.5 py-1.5 text-xs text-red-300"
        >
          {error}
        </p>
      ) : null}

      {isRejecting ? (
        <form
          onSubmit={handleRejectSubmit}
          onKeyDown={handleRejectFormKeyDown}
          onClick={(event) => {
            event.stopPropagation();
          }}
          className="mt-3 flex flex-wrap items-center gap-2"
        >
          <input
            type="text"
            aria-label="Rejection reason"
            placeholder="Optional corrective feedback for the agent..."
            value={rejectReason}
            disabled={isSubmitting}
            onChange={(event) => {
              setRejectReason(event.target.value);
            }}
            autoFocus
            className="min-w-[220px] flex-1 rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-red-400 focus:outline-none disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={isSubmitting}
            className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Confirm Reject
          </button>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => {
              updateRejecting(false);
            }}
            className="rounded-md border border-slate-700 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Cancel
          </button>
        </form>
      ) : null}
    </article>
  );
});
