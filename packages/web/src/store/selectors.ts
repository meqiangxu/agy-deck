import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { type DashboardCounts } from './dashboard-store.js';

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
