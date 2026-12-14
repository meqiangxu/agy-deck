import {
  type ApprovalRequest,
  type SessionState,
  type SessionStatus,
} from '@agy-deck/shared';

export const DEFAULT_MAX_ACTIVITY_ENTRIES = 100;

export const EMPTY_SESSION_ACTIVITIES: readonly SessionActivityEntry[] = [];

let nextActivitySeq = 0;

function getNextActivitySeq(): number {
  nextActivitySeq += 1;
  return nextActivitySeq;
}

/** Client-side recorded activity entry for a session. */
export interface SessionActivityEntry {
  readonly id: string;
  readonly sessionId: string;
  readonly kind: 'status' | 'reply';
  readonly status: SessionStatus;
  readonly message: string;
  readonly timestamp: number;
}

/** Unified timeline item rendered in the Live Activity tab. */
export type TimelineItem =
  | {
      readonly kind: 'status';
      readonly id: string;
      readonly timestamp: number;
      readonly status: SessionStatus;
      readonly message: string;
    }
  | {
      readonly kind: 'reply';
      readonly id: string;
      readonly timestamp: number;
      readonly message: string;
    }
  | {
      readonly kind: 'approval';
      readonly id: string;
      readonly timestamp: number;
      readonly approval: ApprovalRequest;
    };

/** Filter pills supported by Live Activity. */
export type TimelineFilter = 'all' | 'status' | 'approvals';

/**
 * Appends a status/action activity entry when `status` or `currentAction`
 * changes, deduplicating identical consecutive entries and capping length.
 */
export function appendSessionActivity(
  current: readonly SessionActivityEntry[],
  previous: SessionState | undefined,
  next: SessionState,
  maxEntries: number = DEFAULT_MAX_ACTIVITY_ENTRIES,
): readonly SessionActivityEntry[] {
  const trimmedAction = next.currentAction.trim();
  const message =
    trimmedAction.length > 0 ? trimmedAction : `Status: ${next.status}`;

  if (
    previous?.status === next.status &&
    previous.currentAction.trim() === trimmedAction
  ) {
    return current;
  }

  const last = current[current.length - 1];
  if (
    last?.kind === 'status' &&
    last.status === next.status &&
    last.message === message
  ) {
    return current;
  }

  const entry: SessionActivityEntry = {
    id: `status-${next.id}-${String(next.updatedAt)}-${String(getNextActivitySeq())}`,
    sessionId: next.id,
    kind: 'status',
    status: next.status,
    message,
    timestamp: next.updatedAt,
  };

  const combined = [...current, entry];
  if (maxEntries > 0 && combined.length > maxEntries) {
    return combined.slice(combined.length - maxEntries);
  }
  return combined;
}

/** Creates an activity entry for a Quick Reply sent from the dashboard. */
export function createReplyActivityEntry(
  sessionId: string,
  message: string,
  timestamp: number,
): SessionActivityEntry {
  return {
    id: `reply-${sessionId}-${String(timestamp)}-${String(getNextActivitySeq())}`,
    sessionId,
    kind: 'reply',
    status: 'running',
    message: message.trim(),
    timestamp,
  };
}

/** Merges activity entries and approvals into a newest-first timeline. */
export function buildSessionTimeline(
  activities: readonly SessionActivityEntry[],
  approvals: readonly ApprovalRequest[],
  filter: TimelineFilter = 'all',
): TimelineItem[] {
  const items: TimelineItem[] = [];

  if (filter === 'all' || filter === 'status') {
    for (const entry of activities) {
      if (entry.kind === 'reply') {
        items.push({
          kind: 'reply',
          id: entry.id,
          timestamp: entry.timestamp,
          message: entry.message,
        });
      } else {
        items.push({
          kind: 'status',
          id: entry.id,
          timestamp: entry.timestamp,
          status: entry.status,
          message: entry.message,
        });
      }
    }
  }

  if (filter === 'all' || filter === 'approvals') {
    for (const approval of approvals) {
      items.push({
        kind: 'approval',
        id: `approval-${approval.id}`,
        timestamp: approval.createdAt,
        approval,
      });
    }
  }

  items.sort((a, b) => {
    if (a.timestamp !== b.timestamp) {
      return b.timestamp - a.timestamp;
    }
    return b.id.localeCompare(a.id);
  });

  return items;
}

export { formatToolInputSummary } from './tool-input.js';
