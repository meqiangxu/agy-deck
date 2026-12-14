import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { normalizeSessionDirtyFileKey } from '../lib/repo-grouping.js';
import { type DashboardCounts } from './dashboard-store.js';

export const DEFAULT_MAX_RECENT_DIRECTORIES = 5;

/** Returns sessions sorted by `updatedAt` descending, tie-broken by `id`. */
export function selectOrderedSessions(
  sessions: Record<string, SessionState>,
): SessionState[] {
  return Object.values(sessions).sort((left, right) => {
    if (right.updatedAt !== left.updatedAt) {
      return right.updatedAt - left.updatedAt;
    }
    return left.id.localeCompare(right.id);
  });
}

/** Returns approvals sorted by `createdAt` descending, tie-broken by `id`. */
export function selectOrderedApprovals(
  approvals: Record<string, ApprovalRequest>,
): ApprovalRequest[] {
  return Object.values(approvals).sort((left, right) => {
    if (right.createdAt !== left.createdAt) {
      return right.createdAt - left.createdAt;
    }
    return left.id.localeCompare(right.id);
  });
}

/** Filters pending approvals and sorts them oldest-first (FIFO). */
export function getPendingApprovals(
  approvals: readonly ApprovalRequest[],
): ApprovalRequest[] {
  return approvals
    .filter((approval) => approval.status === 'pending')
    .sort(
      (left, right) =>
        left.createdAt - right.createdAt || left.id.localeCompare(right.id),
    );
}

/** Returns pending approvals sorted oldest-first (FIFO). */
export function selectPendingApprovals(
  approvals: Readonly<Record<string, ApprovalRequest>>,
): ApprovalRequest[] {
  return getPendingApprovals(Object.values(approvals));
}

/** Returns non-archived sessions with one or more dirty files. */
export function selectReviewSessions(
  sessions: Record<string, SessionState>,
): SessionState[] {
  return selectOrderedSessions(sessions).filter(
    (session) => session.status !== 'archived' && session.dirtyFiles.length > 0,
  );
}

/** Computes TopBar running, blocked, and review badge counts. */
export function selectDashboardCounts(
  sessions: Record<string, SessionState>,
): DashboardCounts {
  let running = 0;
  let blocked = 0;
  let review = 0;

  for (const session of Object.values(sessions)) {
    if (session.status === 'running') {
      running += 1;
    } else if (session.status === 'blocked') {
      blocked += 1;
    }

    if (session.status !== 'archived' && session.dirtyFiles.length > 0) {
      review += 1;
    }
  }

  return { running, blocked, review };
}

/** Counts non-archived sessions with one or more dirty files. */
export function selectReviewSessionCount(
  sessions: Record<string, SessionState>,
): number {
  let count = 0;
  for (const session of Object.values(sessions)) {
    if (session.status !== 'archived' && session.dirtyFiles.length > 0) {
      count += 1;
    }
  }
  return count;
}

/**
 * Returns sorted unique recent directories (`repoRoot` and `cwd`) from all
 * sessions, capped at `limit`.
 */
export function selectRecentDirectories(
  sessions: Record<string, SessionState>,
  limit = DEFAULT_MAX_RECENT_DIRECTORIES,
): string[] {
  if (limit <= 0) {
    return [];
  }
  const unique = new Set<string>();
  for (const session of Object.values(sessions)) {
    const trimmedRoot = session.repoRoot?.trim();
    if (trimmedRoot !== undefined && trimmedRoot.length > 0) {
      unique.add(trimmedRoot);
    }
    const trimmedCwd = session.cwd.trim();
    if (trimmedCwd.length > 0) {
      unique.add(trimmedCwd);
    }
  }
  return [...unique].sort((a, b) => a.localeCompare(b)).slice(0, limit);
}

/**
 * Returns sorted unique normalized dirty-file keys across all non-archived
 * sessions other than `excludeSessionId`.
 */
export function selectOtherSessionsDirtyFileKeys(
  sessions: Record<string, SessionState>,
  excludeSessionId: string,
): string[] {
  const keys = new Set<string>();
  for (const peer of Object.values(sessions)) {
    if (peer.id === excludeSessionId || peer.status === 'archived') {
      continue;
    }
    for (const dirtyFile of peer.dirtyFiles) {
      if (dirtyFile.trim().length === 0) {
        continue;
      }
      keys.add(normalizeSessionDirtyFileKey(peer, dirtyFile));
    }
  }
  return [...keys].sort();
}

/** Counts all sessions in the store without sorting. */
export function selectSessionCount(
  sessions: Record<string, SessionState>,
): number {
  return Object.keys(sessions).length;
}

/** Counts approvals currently in `pending` status without sorting. */
export function selectPendingApprovalCount(
  approvals: Record<string, ApprovalRequest>,
): number {
  let count = 0;
  for (const approval of Object.values(approvals)) {
    if (approval.status === 'pending') {
      count += 1;
    }
  }
  return count;
}
