import {
  type SessionHandoffRequest,
  type SessionHandoffResponse,
} from '@agy-deck/shared';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  GitFork,
  Loader2,
  X,
} from 'lucide-react';
import { type SubmitEvent, useEffect, useRef, useState } from 'react';
import {
  type SessionActionRequestOptions,
  isRouteUnavailableError,
} from '../api/client.js';
import { getDashboardTransport } from '../transport/registry.js';
import { ContextUsageBar } from '../features/mission-control/ContextUsageBar.js';
import { clampContextUsagePct } from '../features/mission-control/mission-control-utils.js';
import { useDashboardStore } from '../store/dashboard-store.js';
import { StatusBadge } from './common/StatusBadge.js';

/** Function signature for invoking the daemon handoff endpoint. */
export type SessionHandoffSender = (
  sessionId: string,
  request: SessionHandoffRequest,
  options?: SessionActionRequestOptions,
) => Promise<SessionHandoffResponse>;

/** Props for {@link HandoffModal}. */
export interface HandoffModalProps {
  readonly onHandoff?: SessionHandoffSender;
}

interface HandoffModalContentProps {
  readonly sessionId: string;
  readonly onHandoff: SessionHandoffSender;
}

function formatHandoffError(error: unknown): string {
  if (isRouteUnavailableError(error)) {
    return 'Handoff endpoint is not available yet on the daemon.';
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return 'Failed to hand off session.';
}

function HandoffModalContent({
  sessionId,
  onHandoff,
}: HandoffModalContentProps) {
  const session = useDashboardStore((state) => state.sessions[sessionId]);
  const closeHandoff = useDashboardStore((state) => state.closeHandoff);
  const selectSession = useDashboardStore((state) => state.selectSession);
  const applyWsEvent = useDashboardStore((state) => state.applyWsEvent);
  const setActiveView = useDashboardStore((state) => state.setActiveView);

  const [targetCwd, setTargetCwd] = useState('');
  const [prompt, setPrompt] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [result, setResult] = useState<SessionHandoffResponse | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing
      ) {
        return;
      }
      if (submitting) {
        return;
      }
      event.preventDefault();
      closeHandoff();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [submitting, closeHandoff]);

  const handleClose = (): void => {
    if (submitting) {
      return;
    }
    closeHandoff();
  };

  const submitHandoff = async (): Promise<void> => {
    if (
      submitting ||
      session === undefined ||
      abortControllerRef.current !== null
    ) {
      return;
    }

    const trimmedTargetCwd = targetCwd.trim();
    const trimmedPrompt = prompt.trim();
    const request: SessionHandoffRequest = {
      ...(trimmedTargetCwd.length > 0 ? { targetCwd: trimmedTargetCwd } : {}),
      ...(trimmedPrompt.length > 0 ? { prompt: trimmedPrompt } : {}),
    };

    const controller = new AbortController();
    abortControllerRef.current = controller;

    setSubmitting(true);
    setErrorMessage(null);

    try {
      const response = await onHandoff(sessionId, request, {
        signal: controller.signal,
      });
      if (!isMountedRef.current || controller.signal.aborted) {
        return;
      }
      applyWsEvent({
        type: 'SESSION_UPSERT',
        payload: response.childSession,
      });
      setResult(response);
    } catch (error) {
      if (!isMountedRef.current || controller.signal.aborted) {
        return;
      }
      setErrorMessage(formatHandoffError(error));
    } finally {
      if (isMountedRef.current && abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        setSubmitting(false);
      }
    }
  };

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void submitHandoff();
  };

  const handleJumpToChild = (): void => {
    if (!result) {
      return;
    }
    closeHandoff();
    setActiveView('mission-control');
    selectSession(result.childSession.id, 'activity');
  };

  const sourceTitle =
    session && session.title.trim().length > 0 ? session.title : sessionId;
  const clampedContextPct = session
    ? clampContextUsagePct(session.contextUsagePct)
    : 0;
  const isHighContext = clampedContextPct > 90;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        aria-hidden="true"
        onClick={handleClose}
        className="fixed inset-0 bg-black/60 backdrop-blur-[1px]"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="handoff-modal-title"
        className="relative z-10 w-full max-w-lg rounded-xl border border-zinc-800 bg-zinc-950 p-6 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2
              id="handoff-modal-title"
              className="flex items-center gap-2 text-base font-semibold text-zinc-100"
            >
              <GitFork className="h-4 w-4 text-sky-400" aria-hidden="true" />
              One-Click Handoff
            </h2>
            <p className="mt-1 text-xs text-zinc-400">
              Summarize this session&apos;s progress and spawn a fresh
              continuation session.
            </p>
          </div>
          <button
            type="button"
            aria-label="Close handoff modal"
            disabled={submitting}
            onClick={handleClose}
            className="rounded-md p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {session === undefined && result === null ? (
          <div className="mt-5 space-y-4">
            <p className="text-sm text-zinc-300">
              Session is no longer available.
            </p>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleClose}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800"
              >
                Close
              </button>
            </div>
          </div>
        ) : result !== null ? (
          <div className="mt-5 space-y-4">
            <div
              role="status"
              className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-950/40 px-3 py-2 text-xs font-medium text-emerald-200"
            >
              <CheckCircle2
                className="h-4 w-4 shrink-0 text-emerald-400"
                aria-hidden="true"
              />
              <span>Handoff Complete</span>
            </div>

            <div className="rounded-lg border border-zinc-800 bg-zinc-900/70 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium text-zinc-100">
                  {result.childSession.title.trim() || result.childSession.id}
                </span>
                <StatusBadge status={result.childSession.status} />
              </div>
              <p className="mt-1 font-mono text-[11px] text-zinc-400">
                ID: {result.childSession.id}
              </p>
              <p className="mt-1 truncate font-mono text-[11px] text-zinc-400">
                {result.childSession.cwd}
              </p>
              <div className="mt-2 inline-flex items-center gap-1 rounded border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-[11px] text-sky-300">
                Parent: {sourceTitle} ({result.parentSessionId})
              </div>
            </div>

            <div>
              <h3 className="text-xs font-medium text-zinc-300">
                Generated Handoff Summary
              </h3>
              <pre className="mt-1.5 max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border border-zinc-800 bg-zinc-900/80 p-3 font-mono text-xs text-zinc-200">
                {result.summary.trim().length > 0
                  ? result.summary
                  : 'No summary text returned.'}
              </pre>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={handleClose}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800"
              >
                Close
              </button>
              <button
                type="button"
                onClick={handleJumpToChild}
                className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-sky-500"
              >
                Jump to New Session
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-5 space-y-4">
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/70 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-sm font-medium text-zinc-100">
                  {sourceTitle}
                </span>
                <span className="font-mono text-[11px] text-zinc-400">
                  {session?.id}
                </span>
              </div>
              <p
                className="mt-1 truncate font-mono text-[11px] text-zinc-400"
                title={session?.cwd}
              >
                {session?.cwd}
              </p>
              <div className="mt-3">
                <ContextUsageBar contextUsagePct={clampedContextPct} />
              </div>
              {isHighContext && (
                <p className="mt-2 flex items-center gap-1.5 text-xs text-rose-300">
                  <AlertTriangle
                    className="h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  Context usage is above 90%. Handing off now is recommended.
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="handoff-target-cwd"
                className="block text-xs font-medium text-zinc-300"
              >
                Target Directory (optional)
              </label>
              <input
                id="handoff-target-cwd"
                type="text"
                value={targetCwd}
                onChange={(event) => {
                  setTargetCwd(event.target.value);
                }}
                disabled={submitting}
                placeholder={session?.cwd ?? ''}
                className="mt-1.5 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none disabled:opacity-50"
              />
            </div>

            <div>
              <label
                htmlFor="handoff-prompt"
                className="block text-xs font-medium text-zinc-300"
              >
                Additional Handoff Instructions (optional)
              </label>
              <textarea
                id="handoff-prompt"
                rows={3}
                value={prompt}
                onChange={(event) => {
                  setPrompt(event.target.value);
                }}
                disabled={submitting}
                placeholder="Focus on remaining tests, edge cases, or specific files..."
                className="mt-1.5 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none disabled:opacity-50"
              />
            </div>

            {submitting && (
              <div
                role="status"
                className="flex items-center gap-2 rounded-lg border border-sky-500/30 bg-sky-950/30 px-3 py-2 text-xs text-sky-200"
              >
                <Loader2
                  className="h-4 w-4 shrink-0 animate-spin text-sky-400"
                  aria-hidden="true"
                />
                <span>
                  Generating handoff summary and launching new session...
                </span>
              </div>
            )}

            {errorMessage !== null && (
              <div
                role="alert"
                className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
              >
                {errorMessage}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={submitting}
                onClick={handleClose}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-white transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  isHighContext
                    ? 'bg-rose-600 hover:bg-rose-500'
                    : 'bg-sky-600 hover:bg-sky-500'
                }`}
              >
                {submitting ? 'Handing Off...' : 'Confirm Handoff'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

function defaultHandoffSender(
  sessionId: string,
  request: SessionHandoffRequest,
  options?: SessionActionRequestOptions,
): Promise<SessionHandoffResponse> {
  return getDashboardTransport().handoffSession(
    sessionId,
    request,
    options?.signal,
  );
}

/**
 * Modal dialog for handing off an active or idle session to a fresh child
 * session with generated summary context and parent lineage.
 */
export function HandoffModal({
  onHandoff = defaultHandoffSender,
}: HandoffModalProps) {
  const handoffSessionId = useDashboardStore((state) => state.handoffSessionId);

  if (handoffSessionId === null) {
    return null;
  }

  return (
    <HandoffModalContent
      key={handoffSessionId}
      sessionId={handoffSessionId}
      onHandoff={onHandoff}
    />
  );
}
