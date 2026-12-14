import {
  type SessionReplyRequest,
  type SessionReplyResponse,
  type SessionState,
} from '@agy-deck/shared';
import { AlertCircle, CheckCircle2, Loader2, Send } from 'lucide-react';
import { type KeyboardEvent, useState } from 'react';
import { DaemonApiError, postSessionReply } from '../../api/client.js';

/** Signature for sending a quick reply (injectable for tests / #12). */
export type SessionReplySender = (
  sessionId: string,
  request: SessionReplyRequest,
) => Promise<SessionReplyResponse>;

/** Props for the Quick Reply tab panel. */
export interface QuickReplyTabProps {
  readonly session: SessionState;
  readonly onSendReply?: SessionReplySender;
  readonly onReplyRecorded?: (
    sessionId: string,
    message: string,
    repliedAt: number,
  ) => void;
}

type SubmitState =
  | { readonly status: 'idle' }
  | { readonly status: 'sending' }
  | { readonly status: 'success'; readonly repliedAt: number }
  | { readonly status: 'error'; readonly message: string };

const IDLE_SUBMIT_STATE: SubmitState = { status: 'idle' };

/**
 * Multi-line Quick Reply composer with Cmd/Ctrl + Enter submit, per-session
 * draft and submit-state preservation, and archived-session guard.
 */
export function QuickReplyTab({
  session,
  onSendReply = postSessionReply,
  onReplyRecorded,
}: QuickReplyTabProps) {
  const [draftsBySession, setDraftsBySession] = useState<
    Record<string, string>
  >({});
  const [submitStateBySession, setSubmitStateBySession] = useState<
    Record<string, SubmitState>
  >({});

  const submitState = submitStateBySession[session.id] ?? IDLE_SUBMIT_STATE;
  const draft = draftsBySession[session.id] ?? '';
  const trimmedDraft = draft.trim();
  const isArchived = session.status === 'archived';
  const isSending = submitState.status === 'sending';
  const canSubmit = !isArchived && !isSending && trimmedDraft.length > 0;

  const updateDraft = (value: string) => {
    const targetSessionId = session.id;
    setDraftsBySession((prev) => ({
      ...prev,
      [targetSessionId]: value,
    }));
    setSubmitStateBySession((prev) => {
      const current = prev[targetSessionId];
      if (current?.status === 'success' || current?.status === 'error') {
        return {
          ...prev,
          [targetSessionId]: IDLE_SUBMIT_STATE,
        };
      }
      return prev;
    });
  };

  const handleSubmit = async () => {
    if (!canSubmit) {
      return;
    }

    const targetSessionId = session.id;
    const messageToSend = trimmedDraft;

    setSubmitStateBySession((prev) => ({
      ...prev,
      [targetSessionId]: { status: 'sending' },
    }));

    try {
      const response = await onSendReply(targetSessionId, {
        message: messageToSend,
      });
      setDraftsBySession((prev) => ({
        ...prev,
        [targetSessionId]: '',
      }));
      setSubmitStateBySession((prev) => ({
        ...prev,
        [targetSessionId]: {
          status: 'success',
          repliedAt: response.repliedAt,
        },
      }));
      onReplyRecorded?.(targetSessionId, messageToSend, response.repliedAt);
    } catch (error: unknown) {
      const isUnavailableError =
        error instanceof DaemonApiError &&
        error.isUnavailable &&
        !(error.status === 404 && error.code === 'SESSION_NOT_FOUND');
      const message = isUnavailableError
        ? 'Quick Reply endpoint is not available yet on the daemon.'
        : error instanceof Error
          ? error.message
          : 'Failed to send reply.';
      setSubmitStateBySession((prev) => ({
        ...prev,
        [targetSessionId]: { status: 'error', message },
      }));
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <div className="flex h-full flex-col gap-4">
      <div>
        <label
          htmlFor="quick-reply-input"
          className="block text-xs font-semibold uppercase tracking-wider text-slate-400"
        >
          Send Instruction to Session
        </label>
        <p className="mt-1 text-xs text-slate-400">
          Press <kbd className="rounded bg-slate-800 px-1 py-0.5">Cmd</kbd> /{' '}
          <kbd className="rounded bg-slate-800 px-1 py-0.5">Ctrl</kbd> +{' '}
          <kbd className="rounded bg-slate-800 px-1 py-0.5">Enter</kbd> to send.
        </p>
      </div>

      {isArchived && (
        <div className="rounded-lg border border-slate-700 bg-slate-900/70 p-3 text-xs text-slate-300">
          This session is archived and cannot receive new replies.
        </div>
      )}

      <textarea
        id="quick-reply-input"
        value={draft}
        onChange={(event) => {
          updateDraft(event.target.value);
        }}
        onKeyDown={handleKeyDown}
        disabled={isArchived || isSending}
        rows={6}
        placeholder={
          isArchived
            ? 'Archived session'
            : 'Type a follow-up prompt or correction...'
        }
        className="w-full resize-y rounded-lg border border-slate-700 bg-slate-950 p-3 text-sm text-slate-100 placeholder-slate-500 focus:border-sky-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
      />

      <div className="flex items-center justify-end">
        <button
          type="button"
          onClick={() => {
            void handleSubmit();
          }}
          disabled={!canSubmit}
          className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isSending ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <Send className="h-4 w-4" aria-hidden="true" />
          )}
          {isSending ? 'Sending...' : 'Send Reply'}
        </button>
      </div>

      {submitState.status === 'success' && (
        <div
          className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-950/30 p-3 text-xs text-emerald-200"
          role="status"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
          <span>Reply dispatched to session.</span>
        </div>
      )}

      {submitState.status === 'error' && (
        <div
          className="flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-950/30 p-3 text-xs text-rose-200"
          role="alert"
        >
          <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
          <span>{submitState.message}</span>
        </div>
      )}
    </div>
  );
}
