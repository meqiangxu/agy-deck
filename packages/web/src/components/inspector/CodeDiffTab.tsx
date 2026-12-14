import { type SessionDiffResponse, type SessionState } from '@agy-deck/shared';
import {
  AlertTriangle,
  CheckCircle2,
  FileCode2,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DaemonApiError, fetchSessionDiff } from '../../api/client.js';
import {
  getSessionConflictingFiles,
  normalizeSessionDirtyFileKey,
} from '../../lib/repo-grouping.js';

export const MAX_DIFF_PREVIEW_CHARS = 100_000;
export const MAX_UNTRACKED_PREVIEW_CHARS = 50_000;

interface TruncatedPreview {
  readonly text: string;
  readonly truncated: boolean;
  readonly omittedChars: number;
}

function truncatePreviewText(
  content: string,
  maxChars: number,
): TruncatedPreview {
  if (content.length <= maxChars) {
    return { text: content, truncated: false, omittedChars: 0 };
  }
  let end = maxChars;
  if (end > 0) {
    const code = content.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return {
    text: content.slice(0, end),
    truncated: true,
    omittedChars: content.length - end,
  };
}

/** Signature for fetching a session's diff (injectable for tests / #12). */
export type SessionDiffFetcher = (
  sessionId: string,
  options?: { readonly signal?: AbortSignal },
) => Promise<SessionDiffResponse>;

/** Props for the Code Diff tab panel. */
export interface CodeDiffTabProps {
  readonly session: SessionState;
  readonly allSessions: readonly SessionState[];
  readonly diffFetcher?: SessionDiffFetcher;
}

type DiffLoadState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading'; readonly sessionId: string }
  | {
      readonly status: 'loaded';
      readonly sessionId: string;
      readonly data: SessionDiffResponse;
    }
  | {
      readonly status: 'unavailable';
      readonly sessionId: string;
      readonly message: string;
    }
  | {
      readonly status: 'error';
      readonly sessionId: string;
      readonly message: string;
    };

/**
 * Displays dirty files with cross-session conflict markers and a diff preview
 * container wired to GET /api/sessions/:id/diff with AbortController support.
 */
export function CodeDiffTab({
  session,
  allSessions,
  diffFetcher = fetchSessionDiff,
}: CodeDiffTabProps) {
  const [diffState, setDiffState] = useState<DiffLoadState>({
    status: 'idle',
  });
  const abortRef = useRef<AbortController | null>(null);

  const effectiveDiffState: DiffLoadState = useMemo(() => {
    if (diffState.status === 'idle' || diffState.sessionId !== session.id) {
      return { status: 'idle' };
    }
    if (
      diffState.status === 'loaded' &&
      diffState.data.sessionId !== session.id
    ) {
      return { status: 'idle' };
    }
    return diffState;
  }, [diffState, session.id]);

  const sessionDirtyFiles = useMemo(
    () => session.dirtyFiles.filter((f) => f.trim().length > 0),
    [session.dirtyFiles],
  );
  const dirtyFilesKey = sessionDirtyFiles.join('\0');

  const displayedDirtyFiles = useMemo(() => {
    if (effectiveDiffState.status === 'loaded') {
      return effectiveDiffState.data.dirtyFiles.filter(
        (f) => f.trim().length > 0,
      );
    }
    return sessionDirtyFiles;
  }, [effectiveDiffState, sessionDirtyFiles]);

  const conflictingKeys = useMemo(
    () =>
      getSessionConflictingFiles(
        { ...session, dirtyFiles: displayedDirtyFiles },
        allSessions,
      ),
    [session, displayedDirtyFiles, allSessions],
  );

  const loadDiff = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setDiffState({ status: 'loading', sessionId: session.id });

    try {
      const data = await diffFetcher(session.id, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        return;
      }
      setDiffState({ status: 'loaded', sessionId: session.id, data });
    } catch (error: unknown) {
      if (controller.signal.aborted) {
        return;
      }
      if (error instanceof DaemonApiError && error.isUnavailable) {
        setDiffState({
          status: 'unavailable',
          sessionId: session.id,
          message: 'Diff preview endpoint is not available yet on the daemon.',
        });
        return;
      }
      const message =
        error instanceof Error ? error.message : 'Failed to load diff.';
      setDiffState({ status: 'error', sessionId: session.id, message });
    }
  }, [diffFetcher, session.id]);

  useEffect(() => {
    if (dirtyFilesKey.length === 0) {
      abortRef.current?.abort();
      setDiffState({ status: 'idle' });
      return () => {
        abortRef.current?.abort();
      };
    }

    void loadDiff();
    return () => {
      abortRef.current?.abort();
    };
  }, [session.id, dirtyFilesKey, loadDiff]);

  const diffPreview = useMemo(() => {
    if (effectiveDiffState.status !== 'loaded') {
      return null;
    }
    const { diff, untrackedFiles } = effectiveDiffState.data;
    return {
      hasDiffContent: diff.trim().length > 0,
      diff: truncatePreviewText(diff, MAX_DIFF_PREVIEW_CHARS),
      untrackedFiles: untrackedFiles.map((untracked) => ({
        ...untracked,
        preview:
          !untracked.binary && untracked.content !== undefined
            ? truncatePreviewText(
                untracked.content,
                MAX_UNTRACKED_PREVIEW_CHARS,
              )
            : null,
      })),
    };
  }, [effectiveDiffState]);

  const showCleanBanner =
    displayedDirtyFiles.length === 0 &&
    (effectiveDiffState.status === 'idle' ||
      (effectiveDiffState.status === 'loaded' &&
        effectiveDiffState.data.diff.trim().length === 0 &&
        effectiveDiffState.data.untrackedFiles.length === 0));

  return (
    <div className="flex h-full flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          Dirty Files ({displayedDirtyFiles.length})
        </h3>
        <button
          type="button"
          onClick={() => {
            void loadDiff();
          }}
          disabled={effectiveDiffState.status === 'loading'}
          className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:bg-slate-700 disabled:opacity-50"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${effectiveDiffState.status === 'loading' ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          Refresh
        </button>
      </div>

      {showCleanBanner && (
        <div className="flex items-center gap-2.5 rounded-lg border border-slate-800 bg-slate-900/50 p-4 text-sm text-slate-300">
          <CheckCircle2
            className="h-4 w-4 shrink-0 text-emerald-400"
            aria-hidden="true"
          />
          <span>Working tree is clean. No uncommitted changes.</span>
        </div>
      )}

      {displayedDirtyFiles.length > 0 && (
        <ul className="space-y-1.5" data-testid="dirty-files-list">
          {displayedDirtyFiles.map((file) => {
            const key = normalizeSessionDirtyFileKey(session, file);
            const hasConflict = conflictingKeys.has(key);
            return (
              <li
                key={file}
                className={`flex items-center justify-between gap-2 rounded border px-3 py-1.5 font-mono text-xs ${
                  hasConflict
                    ? 'border-rose-500/40 bg-rose-950/30 text-rose-200'
                    : 'border-slate-800 bg-slate-900/60 text-slate-300'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2 truncate">
                  <FileCode2
                    className="h-3.5 w-3.5 shrink-0 text-slate-400"
                    aria-hidden="true"
                  />
                  <span className="truncate">{file}</span>
                </span>
                {hasConflict && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded bg-rose-500/20 px-1.5 py-0.5 text-[11px] font-sans font-medium text-rose-300">
                    <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                    Overlap
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {effectiveDiffState.status === 'loading' && (
        <div
          className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/60 p-4 text-sm text-slate-300"
          role="status"
        >
          <Loader2
            className="h-4 w-4 animate-spin text-sky-400"
            aria-hidden="true"
          />
          <span>Loading diff preview...</span>
        </div>
      )}

      {effectiveDiffState.status === 'unavailable' && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-950/20 p-4 text-sm text-amber-200">
          <p className="font-medium">Diff preview unavailable</p>
          <p className="mt-1 text-xs text-amber-300/80">
            {effectiveDiffState.message}
          </p>
        </div>
      )}

      {effectiveDiffState.status === 'error' && (
        <div
          className="rounded-lg border border-rose-500/40 bg-rose-950/30 p-4 text-sm text-rose-200"
          role="alert"
        >
          <p className="font-medium">Failed to load diff</p>
          <p className="mt-1 text-xs text-rose-300/80">
            {effectiveDiffState.message}
          </p>
        </div>
      )}

      {diffPreview !== null && !showCleanBanner && (
        <div className="space-y-4" data-testid="diff-preview-panel">
          {diffPreview.hasDiffContent ? (
            <div className="space-y-1.5">
              <pre className="max-h-96 overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-200">
                {diffPreview.diff.text}
              </pre>
              {diffPreview.diff.truncated && (
                <p
                  data-testid="diff-truncated-notice"
                  className="text-xs text-amber-300"
                >
                  Diff preview truncated at{' '}
                  {MAX_DIFF_PREVIEW_CHARS.toLocaleString()} characters (
                  {diffPreview.diff.omittedChars.toLocaleString()} characters
                  omitted).
                </p>
              )}
            </div>
          ) : (
            <p className="rounded-lg border border-slate-800 bg-slate-900/40 p-3 text-xs text-slate-400">
              No tracked diff hunks returned.
            </p>
          )}

          {diffPreview.untrackedFiles.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Untracked Files ({diffPreview.untrackedFiles.length})
              </h4>
              {diffPreview.untrackedFiles.map((untracked) => (
                <div
                  key={untracked.path}
                  className="rounded-lg border border-slate-800 bg-slate-950/80 p-3"
                >
                  <p className="font-mono text-xs font-medium text-emerald-300">
                    + {untracked.path}
                  </p>
                  {untracked.binary ? (
                    <p className="mt-1 text-xs text-slate-400">
                      Binary file omitted.
                    </p>
                  ) : (
                    untracked.preview !== null && (
                      <>
                        <pre className="mt-2 max-h-48 overflow-auto font-mono text-xs text-slate-300">
                          {untracked.preview.text}
                        </pre>
                        {untracked.preview.truncated && (
                          <p
                            data-testid="untracked-truncated-notice"
                            className="mt-1.5 text-xs text-amber-300"
                          >
                            File preview truncated at{' '}
                            {MAX_UNTRACKED_PREVIEW_CHARS.toLocaleString()}{' '}
                            characters (
                            {untracked.preview.omittedChars.toLocaleString()}{' '}
                            characters omitted).
                          </p>
                        )}
                      </>
                    )
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
