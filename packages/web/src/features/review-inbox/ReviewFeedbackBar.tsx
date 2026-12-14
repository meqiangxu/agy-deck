import { type SessionState } from '@agy-deck/shared';
import { AlertCircle, CheckCircle2, Loader2, Send, X } from 'lucide-react';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { DaemonApiError, postSessionReply } from '../../api/client.js';
import { type SessionReplySender } from '../../components/inspector/QuickReplyTab.js';

const TOAST_AUTO_DISMISS_MS = 5_000;

type ReviewToast =
  | { readonly kind: 'success'; readonly message: string }
  | { readonly kind: 'error'; readonly message: string };

/** Props for {@link ReviewFeedbackBar}. */
export interface ReviewFeedbackBarProps {
  readonly session: SessionState;
  readonly onSendReply?: SessionReplySender;
  readonly onReplyRecorded?: (
    sessionId: string,
    message: string,
    repliedAt: number,
  ) => void;
}

/**
 * Pinned bottom review feedback composer that sends feedback back to the
 * agent via `POST /api/sessions/:id/reply` with per-session draft/sending
 * isolation and dismissible toast notifications.
 */
export function ReviewFeedbackBar({
  session,
  onSendReply = postSessionReply,
  onReplyRecorded,
}: ReviewFeedbackBarProps) {
  const [draftsBySession, setDraftsBySession] = useState<
    Record<string, string>
  >({});
  const [sendingBySession, setSendingBySession] = useState<
    Record<string, boolean>
  >({});
  const [toast, setToast] = useState<ReviewToast | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);
  const inFlightSessionsRef = useRef<Set<string>>(new Set());

  const clearToastTimer = () => {
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clearToastTimer();
    };
  }, []);

  const showToast = (nextToast: ReviewToast) => {
    if (!isMountedRef.current) {
      return;
    }
    clearToastTimer();
    setToast(nextToast);
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, TOAST_AUTO_DISMISS_MS);
  };

  const dismissToast = () => {
    clearToastTimer();
    setToast(null);
  };

  const draft = draftsBySession[session.id] ?? '';
  const trimmedDraft = draft.trim();
  const isArchived = session.status === 'archived';
  const isSending = sendingBySession[session.id] === true;
  const canSubmit = !isArchived && !isSending && trimmedDraft.length > 0;

  const updateDraft = (value: string) => {
    const targetSessionId = session.id;
    setDraftsBySession((prev) => ({
      ...prev,
      [targetSessionId]: value,
    }));
  };

  const handleSubmit = async () => {
    const targetSessionId = session.id;
    if (!canSubmit || inFlightSessionsRef.current.has(targetSessionId)) {
      return;
    }

    const messageToSend = trimmedDraft;
    inFlightSessionsRef.current.add(targetSessionId);

    setSendingBySession((prev) => ({
      ...prev,
      [targetSessionId]: true,
    }));

    try {
      const response = await onSendReply(targetSessionId, {
        message: messageToSend,
      });
      onReplyRecorded?.(targetSessionId, messageToSend, response.repliedAt);
      if (isMountedRef.current) {
        setDraftsBySession((prev) => ({
          ...prev,
          [targetSessionId]: '',
        }));
        showToast({
          kind: 'success',
          message: 'Review feedback sent back to agent.',
        });
      }
    } catch (error: unknown) {
      if (isMountedRef.current) {
        const isUnavailableError =
          error instanceof DaemonApiError &&
          error.isUnavailable &&
          !(error.status === 404 && error.code === 'SESSION_NOT_FOUND');
        const message = isUnavailableError
          ? 'Quick Reply endpoint is not available yet on the daemon.'
          : error instanceof Error
            ? error.message
            : 'Failed to send feedback.';
        showToast({ kind: 'error', message });
      }
    } finally {
      inFlightSessionsRef.current.delete(targetSessionId);
      if (isMountedRef.current) {
        setSendingBySession((prev) => ({
          ...prev,
          [targetSessionId]: false,
        }));
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <div className="shrink-0 border-t border-zinc-800 bg-zinc-950/90 p-4">
      {toast !== null && (
        <div
          data-testid="review-toast"
          role={toast.kind === 'error' ? 'alert' : 'status'}
          className={`mb-3 flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
            toast.kind === 'error'
              ? 'border-rose-500/40 bg-rose-950/40 text-rose-200'
              : 'border-emerald-500/40 bg-emerald-950/40 text-emerald-200'
          }`}
        >
          <span className="flex items-center gap-2">
            {toast.kind === 'error' ? (
              <AlertCircle
                className="h-4 w-4 shrink-0 text-rose-400"
                aria-hidden="true"
              />
            ) : (
              <CheckCircle2
                className="h-4 w-4 shrink-0 text-emerald-400"
                aria-hidden="true"
              />
            )}
            <span>{toast.message}</span>
          </span>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={dismissToast}
            className="rounded p-0.5 text-current opacity-70 transition hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="review-feedback-input"
            className="text-xs font-semibold uppercase tracking-wider text-zinc-400"
          >
            Review Feedback
          </label>
          <span className="text-[11px] text-zinc-500">
            <kbd className="rounded bg-zinc-800 px-1 py-0.5 text-zinc-300">
              Cmd
            </kbd>{' '}
            /{' '}
            <kbd className="rounded bg-zinc-800 px-1 py-0.5 text-zinc-300">
              Ctrl
            </kbd>{' '}
            +{' '}
            <kbd className="rounded bg-zinc-800 px-1 py-0.5 text-zinc-300">
              Enter
            </kbd>
          </span>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <textarea
            id="review-feedback-input"
            aria-label="Review feedback"
            value={draft}
            onChange={(event) => {
              updateDraft(event.target.value);
            }}
            onKeyDown={handleKeyDown}
            disabled={isArchived || isSending}
            rows={3}
            placeholder={
              isArchived
                ? 'Archived session'
                : 'Describe requested changes or follow-up instructions...'
            }
            className="min-w-0 flex-1 resize-y rounded-lg border border-zinc-700 bg-zinc-900/90 p-2.5 text-sm text-zinc-100 placeholder-zinc-500 focus:border-sky-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
          />
          <button
            type="button"
            onClick={() => {
              void handleSubmit();
            }}
            disabled={!canSubmit}
            className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg bg-sky-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSending ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="h-4 w-4" aria-hidden="true" />
            )}
            {isSending ? 'Sending...' : 'Send Back to Agent'}
          </button>
        </div>
      </div>
    </div>
  );
}
