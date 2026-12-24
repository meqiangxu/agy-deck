import {
  type SessionReplyRequest,
  type SessionReplyResponse,
  type SessionState,
} from '@agy-deck/shared';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { isRouteUnavailableError } from '../api/client.js';
import { getDashboardTransport } from '../transport/registry.js';

/** Signature for sending a quick reply (injectable for tests / #12). */
export type SessionReplySender = (
  sessionId: string,
  request: SessionReplyRequest,
) => Promise<SessionReplyResponse>;

/** Per-session submission state tracked by {@link useSessionReplyComposer}. */
export type ReplySubmitState =
  | { readonly status: 'idle' }
  | { readonly status: 'sending' }
  | { readonly status: 'success'; readonly repliedAt: number }
  | { readonly status: 'error'; readonly message: string };

const IDLE_SUBMIT_STATE: ReplySubmitState = { status: 'idle' };

/** Options for {@link useSessionReplyComposer}. */
export interface UseSessionReplyComposerOptions {
  readonly session: Pick<SessionState, 'id' | 'status'>;
  readonly onSendReply?: SessionReplySender;
  readonly onReplyRecorded?: (
    sessionId: string,
    message: string,
    repliedAt: number,
  ) => void;
  readonly onSuccess?: (
    sessionId: string,
    message: string,
    repliedAt: number,
  ) => void;
  readonly onError?: (sessionId: string, message: string) => void;
  readonly fallbackErrorMessage?: string;
}

/** Return value from {@link useSessionReplyComposer}. */
export interface UseSessionReplyComposerResult {
  readonly draft: string;
  readonly submitState: ReplySubmitState;
  readonly isArchived: boolean;
  readonly isSending: boolean;
  readonly canSubmit: boolean;
  readonly updateDraft: (value: string) => void;
  readonly submit: () => Promise<void>;
  readonly handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}

/**
 * Formats an error thrown while dispatching a session reply into a
 * user-facing message, distinguishing unavailable daemon endpoints from
 * `SESSION_NOT_FOUND` 404s.
 */
export function formatSessionReplyError(
  error: unknown,
  fallbackMessage = 'Failed to send reply.',
): string {
  if (isRouteUnavailableError(error)) {
    return 'Quick Reply endpoint is not available yet on the daemon.';
  }
  return error instanceof Error ? error.message : fallbackMessage;
}

function defaultReplySender(
  sessionId: string,
  request: SessionReplyRequest,
): Promise<SessionReplyResponse> {
  return getDashboardTransport().postSessionReply(sessionId, request);
}

/**
 * Shared reply composer hook managing per-session drafts, submission state,
 * `Cmd/Ctrl + Enter` shortcut, synchronous double-submit guard, and unmount
 * safety while still invoking `onReplyRecorded` for completed requests.
 */
export function useSessionReplyComposer({
  session,
  onSendReply = defaultReplySender,
  onReplyRecorded,
  onSuccess,
  onError,
  fallbackErrorMessage = 'Failed to send reply.',
}: UseSessionReplyComposerOptions): UseSessionReplyComposerResult {
  const [draftsBySession, setDraftsBySession] = useState<
    Record<string, string>
  >({});
  const [submitStateBySession, setSubmitStateBySession] = useState<
    Record<string, ReplySubmitState>
  >({});
  const isMountedRef = useRef(true);
  const inFlightSessionsRef = useRef<Set<string>>(new Set());
  const onReplyRecordedRef = useRef(onReplyRecorded);
  const onSuccessRef = useRef(onSuccess);
  const onErrorRef = useRef(onError);

  onReplyRecordedRef.current = onReplyRecorded;
  onSuccessRef.current = onSuccess;
  onErrorRef.current = onError;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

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

  const submit = async () => {
    const targetSessionId = session.id;
    if (!canSubmit || inFlightSessionsRef.current.has(targetSessionId)) {
      return;
    }

    const messageToSend = trimmedDraft;
    inFlightSessionsRef.current.add(targetSessionId);

    setSubmitStateBySession((prev) => ({
      ...prev,
      [targetSessionId]: { status: 'sending' },
    }));

    try {
      const response = await onSendReply(targetSessionId, {
        message: messageToSend,
      });
      onReplyRecordedRef.current?.(
        targetSessionId,
        messageToSend,
        response.repliedAt,
      );
      if (isMountedRef.current) {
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
        onSuccessRef.current?.(
          targetSessionId,
          messageToSend,
          response.repliedAt,
        );
      }
    } catch (error: unknown) {
      if (isMountedRef.current) {
        const message = formatSessionReplyError(error, fallbackErrorMessage);
        setSubmitStateBySession((prev) => ({
          ...prev,
          [targetSessionId]: { status: 'error', message },
        }));
        onErrorRef.current?.(targetSessionId, message);
      }
    } finally {
      inFlightSessionsRef.current.delete(targetSessionId);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void submit();
    }
  };

  return {
    draft,
    submitState,
    isArchived,
    isSending,
    canSubmit,
    updateDraft,
    submit,
    handleKeyDown,
  };
}
