import { type SessionState } from '@agy-deck/shared';
import { AlertCircle, CheckCircle2, Loader2, Send } from 'lucide-react';
import {
  type SessionReplySender,
  useSessionReplyComposer,
} from '../../hooks/useSessionReplyComposer.js';

export type { SessionReplySender };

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

/**
 * Multi-line Quick Reply composer with Cmd/Ctrl + Enter submit, per-session
 * draft and submit-state preservation, and archived-session guard.
 */
export function QuickReplyTab({
  session,
  onSendReply,
  onReplyRecorded,
}: QuickReplyTabProps) {
  const {
    draft,
    submitState,
    isArchived,
    isSending,
    canSubmit,
    updateDraft,
    submit,
    handleKeyDown,
  } = useSessionReplyComposer({
    session,
    onSendReply,
    onReplyRecorded,
    fallbackErrorMessage: 'Failed to send reply.',
  });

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
            void submit();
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
