import { type SessionDiffResponse, type SessionState } from '@agy-deck/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isRouteUnavailableError } from '../../api/client.js';
import { getDashboardTransport } from '../../transport/registry.js';
import {
  getSessionConflictingFiles,
  normalizeSessionDirtyFileKey,
} from '../../lib/repo-grouping.js';
import { useDashboardStore } from '../../store/dashboard-store.js';

/** Signature for fetching a session's diff (injectable for tests). */
export type SessionDiffFetcher = (
  sessionId: string,
  options?: { readonly signal?: AbortSignal },
) => Promise<SessionDiffResponse>;

/** Loading state machine for a session diff request. */
export type DiffLoadState =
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

/** Options for the {@link useSessionDiff} hook. */
export interface UseSessionDiffOptions {
  readonly session: SessionState;
  readonly allSessions?: readonly SessionState[];
  readonly peerDirtyFileKeys?: readonly string[];
  readonly diffFetcher?: SessionDiffFetcher;
  readonly refreshTrigger?: number | string;
}

/** Return value from {@link useSessionDiff}. */
export interface UseSessionDiffResult {
  readonly diffState: DiffLoadState;
  readonly displayedDirtyFiles: readonly string[];
  readonly conflictingKeys: ReadonlySet<string>;
  readonly showCleanBanner: boolean;
  readonly refresh: () => Promise<void>;
}

function defaultDiffFetcher(
  sessionId: string,
  options?: { readonly signal?: AbortSignal },
): Promise<SessionDiffResponse> {
  return getDashboardTransport().getSessionDiff(sessionId, options?.signal);
}

/**
 * Fetches and manages `GET /api/sessions/:id/diff` state with AbortController
 * cancellation, stale-session protection, and conflict key calculation.
 */
export function useSessionDiff({
  session,
  allSessions,
  peerDirtyFileKeys,
  diffFetcher = defaultDiffFetcher,
  refreshTrigger,
}: UseSessionDiffOptions): UseSessionDiffResult {
  const [rawDiffState, setRawDiffState] = useState<DiffLoadState>({
    status: 'idle',
  });
  const abortRef = useRef<AbortController | null>(null);
  const replyRevision = useDashboardStore(
    (state) => state.replyRevisionBySessionId[session.id] ?? 0,
  );

  const diffState: DiffLoadState = useMemo(() => {
    if (
      rawDiffState.status === 'idle' ||
      rawDiffState.sessionId !== session.id
    ) {
      return { status: 'idle' };
    }
    if (
      rawDiffState.status === 'loaded' &&
      rawDiffState.data.sessionId !== session.id
    ) {
      return { status: 'idle' };
    }
    return rawDiffState;
  }, [rawDiffState, session.id]);

  const sessionDirtyFiles = useMemo(
    () => session.dirtyFiles.filter((file) => file.trim().length > 0),
    [session.dirtyFiles],
  );
  const dirtyFilesKey = sessionDirtyFiles.join('\0');

  const isGitBacked =
    session.repoRoot !== undefined && session.repoRoot.trim().length > 0;
  const isActiveSession = session.status !== 'archived';
  const shouldAutoFetch =
    sessionDirtyFiles.length > 0 || isGitBacked || isActiveSession;
  const loadedDirtyFiles = useMemo(
    () =>
      diffState.status === 'loaded'
        ? diffState.data.dirtyFiles.filter((file) => file.trim().length > 0)
        : null,
    [diffState],
  );
  const displayedDirtyFiles = loadedDirtyFiles ?? sessionDirtyFiles;

  const conflictingKeys = useMemo(() => {
    if (peerDirtyFileKeys !== undefined) {
      if (session.status === 'archived' || displayedDirtyFiles.length === 0) {
        return new Set<string>();
      }
      const peerSet = new Set(peerDirtyFileKeys);
      const conflicts = new Set<string>();
      for (const file of displayedDirtyFiles) {
        const key = normalizeSessionDirtyFileKey(
          { cwd: session.cwd, repoRoot: session.repoRoot },
          file,
        );
        if (peerSet.has(key)) {
          conflicts.add(key);
        }
      }
      return conflicts;
    }
    return getSessionConflictingFiles(
      {
        id: session.id,
        status: session.status,
        cwd: session.cwd,
        repoRoot: session.repoRoot,
        dirtyFiles: displayedDirtyFiles,
      },
      allSessions ?? [],
    );
  }, [
    session.id,
    session.status,
    session.cwd,
    session.repoRoot,
    displayedDirtyFiles,
    peerDirtyFileKeys,
    allSessions,
  ]);

  const refresh = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setRawDiffState({ status: 'loading', sessionId: session.id });

    try {
      const data = await diffFetcher(session.id, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        return;
      }
      setRawDiffState({ status: 'loaded', sessionId: session.id, data });
    } catch (error: unknown) {
      if (controller.signal.aborted) {
        return;
      }
      if (isRouteUnavailableError(error)) {
        setRawDiffState({
          status: 'unavailable',
          sessionId: session.id,
          message: 'Diff preview endpoint is not available yet on the daemon.',
        });
        return;
      }
      const message =
        error instanceof Error ? error.message : 'Failed to load diff.';
      setRawDiffState({ status: 'error', sessionId: session.id, message });
    }
  }, [diffFetcher, session.id]);

  useEffect(() => {
    if (!shouldAutoFetch) {
      abortRef.current?.abort();
      setRawDiffState({ status: 'idle' });
      return () => {
        abortRef.current?.abort();
      };
    }

    void refresh();
    return () => {
      abortRef.current?.abort();
    };
  }, [
    session.id,
    dirtyFilesKey,
    shouldAutoFetch,
    replyRevision,
    refreshTrigger,
    refresh,
  ]);

  const showCleanBanner =
    displayedDirtyFiles.length === 0 &&
    ((diffState.status === 'idle' && !shouldAutoFetch) ||
      (diffState.status === 'loaded' &&
        diffState.data.diff.trim().length === 0 &&
        diffState.data.untrackedFiles.length === 0));

  return {
    diffState,
    displayedDirtyFiles,
    conflictingKeys,
    showCleanBanner,
    refresh,
  };
}
