import {
  type ApprovalRequest,
  type SessionState,
  type SessionStatus,
} from '@agy-deck/shared';

export type ContextUsageLevel = 'normal' | 'warning' | 'critical';

export type MissionControlGroupBy = 'status' | 'repo';

export type StatusLaneId = 'running' | 'blocked' | 'idle_done' | 'archived';

export interface SessionGroup {
  id: string;
  label: string;
  subtitle?: string;
  sessions: SessionState[];
}

export interface FormattedToolInput {
  primaryCommand?: string;
  formattedJson?: string;
}

const NO_REPO_GROUP_ID = '__no_repo__';

const STATUS_URGENCY_ORDER: Record<SessionStatus, number> = {
  error: 0,
  blocked: 1,
  running: 2,
  idle: 3,
  done: 4,
  archived: 5,
};

/** Maps a context usage percentage to normal, warning, or critical. */
export function getContextUsageLevel(pct: number): ContextUsageLevel {
  if (!Number.isFinite(pct)) {
    return 'normal';
  }
  if (pct > 90) {
    return 'critical';
  }
  if (pct > 75) {
    return 'warning';
  }
  return 'normal';
}

/** Clamps and rounds a context usage percentage into [0, 100]. */
export function clampContextUsagePct(pct: number): number {
  if (!Number.isFinite(pct)) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round(pct)));
}

/** Maps a SessionStatus to its corresponding Mission Control swimlane. */
export function getStatusLane(status: SessionStatus): StatusLaneId {
  switch (status) {
    case 'running':
      return 'running';
    case 'blocked':
    case 'error':
      return 'blocked';
    case 'idle':
    case 'done':
      return 'idle_done';
    case 'archived':
      return 'archived';
  }
}

/** Filters pending approvals and sorts them oldest-first (FIFO). */
export function getPendingApprovals(
  approvals: readonly ApprovalRequest[],
): ApprovalRequest[] {
  return approvals
    .filter((approval) => approval.status === 'pending')
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/** Filters error sessions and sorts them newest-first. */
export function getErrorSessions(
  sessions: readonly SessionState[],
): SessionState[] {
  return sessions
    .filter((session) => session.status === 'error')
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

function compareUpdatedDesc(a: SessionState, b: SessionState): number {
  return b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
}

/** Groups sessions into status swimlanes. */
export function groupSessionsByStatus(
  sessions: readonly SessionState[],
  showArchived: boolean,
): SessionGroup[] {
  const buckets: Record<StatusLaneId, SessionState[]> = {
    running: [],
    blocked: [],
    idle_done: [],
    archived: [],
  };

  for (const session of sessions) {
    const lane = getStatusLane(session.status);
    buckets[lane].push(session);
  }

  for (const list of Object.values(buckets)) {
    list.sort(compareUpdatedDesc);
  }

  const groups: SessionGroup[] = [
    { id: 'running', label: 'Running', sessions: buckets.running },
    { id: 'blocked', label: 'Blocked', sessions: buckets.blocked },
    { id: 'idle_done', label: 'Idle / Done', sessions: buckets.idle_done },
  ];

  if (showArchived) {
    groups.push({
      id: 'archived',
      label: 'Archived',
      sessions: buckets.archived,
    });
  }

  return groups;
}

function normalizeRepoRoot(repoRoot: string): string {
  const trimmed = repoRoot.trim();
  if (trimmed === '/') {
    return '/';
  }
  const stripped = trimmed.replace(/[\\/]+$/, '');
  return stripped.length > 0 ? stripped : trimmed;
}

function getRepoBasename(repoRoot: string): string {
  const normalized = normalizeRepoRoot(repoRoot);
  if (normalized === '/') {
    return '/';
  }
  const parts = normalized.split(/[\\/]/);
  const last = parts[parts.length - 1];
  return last && last.length > 0 ? last : normalized;
}

function compareRepoSessionUrgency(a: SessionState, b: SessionState): number {
  const urgencyDiff =
    STATUS_URGENCY_ORDER[a.status] - STATUS_URGENCY_ORDER[b.status];
  if (urgencyDiff !== 0) {
    return urgencyDiff;
  }
  return compareUpdatedDesc(a, b);
}

/**
 * Groups sessions by repository root, with non-Git sessions in a trailing
 * bucket.
 */
export function groupSessionsByRepo(
  sessions: readonly SessionState[],
  showArchived: boolean,
): SessionGroup[] {
  const visibleSessions = showArchived
    ? sessions
    : sessions.filter((session) => session.status !== 'archived');

  const repoBuckets = new Map<string, SessionState[]>();
  const noRepoSessions: SessionState[] = [];

  for (const session of visibleSessions) {
    const rawRoot = session.repoRoot?.trim();
    if (!rawRoot) {
      noRepoSessions.push(session);
      continue;
    }
    const root = normalizeRepoRoot(rawRoot);
    const existing = repoBuckets.get(root);
    if (existing) {
      existing.push(session);
    } else {
      repoBuckets.set(root, [session]);
    }
  }

  const repoGroups: SessionGroup[] = Array.from(repoBuckets.entries()).map(
    ([root, groupSessions]) => ({
      id: root,
      label: getRepoBasename(root),
      subtitle: root,
      sessions: [...groupSessions].sort(compareRepoSessionUrgency),
    }),
  );

  repoGroups.sort(
    (a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
  );

  if (noRepoSessions.length > 0) {
    repoGroups.push({
      id: NO_REPO_GROUP_ID,
      label: 'Other / No Git Repo',
      sessions: [...noRepoSessions].sort(compareRepoSessionUrgency),
    });
  }

  return repoGroups;
}

/** Deduplicates conflict IDs and resolves them to peer session titles. */
export function resolveConflictPeerTitles(
  session: SessionState,
  sessionsById: ReadonlyMap<string, SessionState>,
): string[] {
  const seen = new Set<string>();
  const titles: string[] = [];

  for (const peerId of session.conflictWithSessionIds) {
    if (seen.has(peerId)) {
      continue;
    }
    seen.add(peerId);
    const peer = sessionsById.get(peerId);
    const title = peer?.title.trim();
    titles.push(title && title.length > 0 ? title : peerId);
  }

  return titles;
}

const COMMAND_KEYS = ['command', 'cmd', 'CommandLine', 'command_line'] as const;

/** Formats toolInput without truncation, extracting any shell command. */
export function formatToolInput(
  toolInput: Record<string, unknown>,
): FormattedToolInput {
  let commandKey: string | undefined;
  let primaryCommand: string | undefined;

  for (const key of COMMAND_KEYS) {
    const candidate = toolInput[key];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      commandKey = key;
      primaryCommand = candidate;
      break;
    }
  }

  const remaining: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(toolInput)) {
    if (key !== commandKey) {
      remaining[key] = value;
    }
  }

  const hasRemaining = Object.keys(remaining).length > 0;
  let formattedJson: string | undefined;

  if (hasRemaining) {
    try {
      formattedJson = JSON.stringify(remaining, null, 2);
    } catch {
      formattedJson = '[Unserializable toolInput]';
    }
  }

  if (primaryCommand === undefined && formattedJson === undefined) {
    formattedJson = '{}';
  }

  return {
    ...(primaryCommand !== undefined ? { primaryCommand } : {}),
    ...(formattedJson !== undefined ? { formattedJson } : {}),
  };
}

const EDITABLE_TARGET_SELECTOR = [
  'input',
  'textarea',
  'select',
  'button',
  'a',
  'summary',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="dialog"]',
  '[role="button"]',
  '[role="link"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="menuitem"]',
  '[role="switch"]',
  '[role="tab"]',
].join(', ');

/** Returns true when keyboard events should not trigger global shortcuts. */
export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) {
    return false;
  }

  if (target.closest(EDITABLE_TARGET_SELECTOR) !== null) {
    return true;
  }

  if (target instanceof HTMLElement && target.isContentEditable) {
    return true;
  }

  return false;
}
