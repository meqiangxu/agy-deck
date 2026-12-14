import {
  type CreateSessionRequest,
  type CreateSessionResponse,
} from '@agy-deck/shared';
import { Check, Copy, Loader2, Plus, Terminal, X } from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type SubmitEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type SessionActionRequestOptions,
  createSession,
} from '../api/client.js';
import { useDashboardStore } from '../store/dashboard-store.js';

/** Function signature for launching a new session via the daemon API. */
export type SessionCreator = (
  request: CreateSessionRequest,
  options?: SessionActionRequestOptions,
) => Promise<CreateSessionResponse>;

/** Props for {@link NewSessionModal}. */
export interface NewSessionModalProps {
  readonly onCreateSession?: SessionCreator;
}

const MAX_RECENT_DIRECTORIES = 5;

function quotePosixArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Formats a POSIX-safe shell command for launching `agy` in the given directory
 * with an initial prompt.
 */
export function formatCliLaunchCommand(cwd: string, prompt: string): string {
  return `cd ${quotePosixArg(cwd)} && agy -p ${quotePosixArg(prompt)}`;
}

interface NewSessionModalContentProps {
  readonly onCreateSession: SessionCreator;
}

function NewSessionModalContent({
  onCreateSession,
}: NewSessionModalContentProps) {
  const sessions = useDashboardStore((state) => state.sessions);
  const setNewSessionModalOpen = useDashboardStore(
    (state) => state.setNewSessionModalOpen,
  );
  const applyWsEvent = useDashboardStore((state) => state.applyWsEvent);
  const setActiveView = useDashboardStore((state) => state.setActiveView);
  const selectSession = useDashboardStore((state) => state.selectSession);

  const [cwd, setCwd] = useState('');
  const [prompt, setPrompt] = useState('');
  const [title, setTitle] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const abortControllerRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const recentDirectories = useMemo(() => {
    const unique = new Set<string>();
    for (const session of Object.values(sessions)) {
      if (session.repoRoot && session.repoRoot.trim().length > 0) {
        unique.add(session.repoRoot.trim());
      }
      if (session.cwd.trim().length > 0) {
        unique.add(session.cwd.trim());
      }
    }
    return [...unique]
      .sort((a, b) => a.localeCompare(b))
      .slice(0, MAX_RECENT_DIRECTORIES);
  }, [sessions]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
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
      setNewSessionModalOpen(false);
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [submitting, setNewSessionModalOpen]);

  const handleClose = (): void => {
    if (submitting) {
      return;
    }
    setNewSessionModalOpen(false);
  };

  const trimmedCwd = cwd.trim();
  const trimmedPrompt = prompt.trim();
  const trimmedTitle = title.trim();
  const canSubmit =
    !submitting && trimmedCwd.length > 0 && trimmedPrompt.length > 0;

  const submitForm = async (): Promise<void> => {
    if (!canSubmit || abortControllerRef.current !== null) {
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;

    setSubmitting(true);
    setErrorMessage(null);
    setCopied(false);

    try {
      const response = await onCreateSession(
        {
          cwd: trimmedCwd,
          prompt: trimmedPrompt,
          ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
        },
        { signal: controller.signal },
      );

      if (!isMountedRef.current || controller.signal.aborted) {
        return;
      }

      applyWsEvent({
        type: 'SESSION_UPSERT',
        payload: response.session,
      });
      setNewSessionModalOpen(false);
      setActiveView('mission-control');
      selectSession(response.session.id, 'activity');
    } catch (error) {
      if (!isMountedRef.current || controller.signal.aborted) {
        return;
      }
      setErrorMessage(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : 'Failed to launch new session.',
      );
    } finally {
      if (isMountedRef.current && abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        setSubmitting(false);
      }
    }
  };

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void submitForm();
  };

  const handlePromptKeyDown = (
    event: ReactKeyboardEvent<HTMLTextAreaElement>,
  ): void => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      void submitForm();
    }
  };

  const fallbackCommand =
    trimmedCwd.length > 0 && trimmedPrompt.length > 0
      ? formatCliLaunchCommand(trimmedCwd, trimmedPrompt)
      : '';

  const handleCopyFallback = async (): Promise<void> => {
    const clipboard = globalThis.navigator.clipboard as
      Partial<Clipboard> | undefined;
    if (
      fallbackCommand.length === 0 ||
      typeof clipboard?.writeText !== 'function'
    ) {
      return;
    }

    try {
      await clipboard.writeText(fallbackCommand);
      if (!isMountedRef.current) {
        return;
      }
      setCopied(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        if (isMountedRef.current) {
          setCopied(false);
        }
      }, 2000);
    } catch {
      // Clipboard access may be blocked in non-secure contexts; ignore.
    }
  };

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
        aria-labelledby="new-session-modal-title"
        className="relative z-10 w-full max-w-lg rounded-xl border border-zinc-800 bg-zinc-950 p-6 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2
              id="new-session-modal-title"
              className="flex items-center gap-2 text-base font-semibold text-zinc-100"
            >
              <Plus className="h-4 w-4 text-sky-400" aria-hidden="true" />
              New Session
            </h2>
            <p className="mt-1 text-xs text-zinc-400">
              Start a new Antigravity CLI session in a local directory or
              worktree.
            </p>
          </div>
          <button
            type="button"
            aria-label="Close new session modal"
            disabled={submitting}
            onClick={handleClose}
            className="rounded-md p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div>
            <label
              htmlFor="new-session-cwd"
              className="block text-xs font-medium text-zinc-300"
            >
              Working Directory
            </label>
            <input
              id="new-session-cwd"
              type="text"
              required
              value={cwd}
              onChange={(event) => {
                setCwd(event.target.value);
              }}
              disabled={submitting}
              placeholder="/path/to/your/repository"
              className="mt-1.5 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none disabled:opacity-50"
            />
            {recentDirectories.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {recentDirectories.map((dir) => (
                  <button
                    key={dir}
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setCwd(dir);
                    }}
                    className="max-w-full truncate rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-300 transition hover:border-sky-500/60 hover:text-sky-200 disabled:opacity-50"
                    title={dir}
                  >
                    {dir}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div>
            <label
              htmlFor="new-session-prompt"
              className="block text-xs font-medium text-zinc-300"
            >
              Initial Prompt
            </label>
            <textarea
              id="new-session-prompt"
              required
              rows={4}
              value={prompt}
              onChange={(event) => {
                setPrompt(event.target.value);
              }}
              onKeyDown={handlePromptKeyDown}
              disabled={submitting}
              placeholder="Describe the task for the new agy session..."
              className="mt-1.5 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none disabled:opacity-50"
            />
            <p className="mt-1 text-[11px] text-zinc-500">
              Press Cmd/Ctrl + Enter to launch.
            </p>
          </div>

          <div>
            <label
              htmlFor="new-session-title"
              className="block text-xs font-medium text-zinc-300"
            >
              Session Title (optional)
            </label>
            <input
              id="new-session-title"
              type="text"
              value={title}
              onChange={(event) => {
                setTitle(event.target.value);
              }}
              disabled={submitting}
              placeholder="Defaults to a summary of your prompt"
              className="mt-1.5 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none disabled:opacity-50"
            />
          </div>

          {errorMessage !== null && (
            <div
              role="alert"
              className="space-y-2 rounded-lg border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200"
            >
              <p>{errorMessage}</p>
              {fallbackCommand.length > 0 && (
                <div className="space-y-1.5 border-t border-rose-500/30 pt-2">
                  <div className="flex items-center justify-between gap-2 text-[11px] text-rose-300">
                    <span className="inline-flex items-center gap-1 font-medium">
                      <Terminal className="h-3 w-3" aria-hidden="true" />
                      Manual CLI Fallback
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        void handleCopyFallback();
                      }}
                      className="inline-flex items-center gap-1 rounded border border-rose-400/40 bg-rose-900/40 px-2 py-0.5 text-[11px] text-rose-100 transition hover:bg-rose-900/70"
                    >
                      {copied ? (
                        <>
                          <Check className="h-3 w-3" aria-hidden="true" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" aria-hidden="true" />
                          Copy Command
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="overflow-x-auto rounded bg-zinc-950/80 p-2 font-mono text-[11px] text-zinc-200">
                    {fallbackCommand}
                  </pre>
                </div>
              )}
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
              disabled={!canSubmit}
              className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? (
                <>
                  <Loader2
                    className="h-3.5 w-3.5 animate-spin"
                    aria-hidden="true"
                  />
                  Launching...
                </>
              ) : (
                'Launch Session'
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** Modal dialog for launching a new Antigravity CLI session. */
export function NewSessionModal({
  onCreateSession = createSession,
}: NewSessionModalProps) {
  const isOpen = useDashboardStore((state) => state.isNewSessionModalOpen);

  if (!isOpen) {
    return null;
  }

  return <NewSessionModalContent onCreateSession={onCreateSession} />;
}
