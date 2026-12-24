import path from 'node:path';
import {
  type ApprovalRequest,
  type DebugMockResponse,
  type GetSessionsResponse,
  type HeartbeatSource,
  type IngestStatusRequest,
  type ResolvedApprovalStatus,
  type SessionState,
  type SessionStatus,
  type WsEvent,
  approvalIdSchema,
  approvalRequestSchema,
  ingestStatusRequestSchema,
  normalizeTimestampMs,
  resolvedApprovalStatusSchema,
  sessionIdSchema,
} from '@agy-deck/shared';
import { type DaemonDatabase } from './db.js';
import { computeSessionConflicts, stringArraysEqual } from './git-conflicts.js';
import { type GitProbeResult } from './git-prober.js';
import {
  type CachedProjectInfo,
  findMatchingProject,
  loadProjectsCache,
} from './projects-cache.js';

const MOCK_APPROVAL_ID = '11111111-1111-4111-8111-111111111111';
const MAX_ACTIVITY_TEXT_CHARS = 512;

function truncateActivityText(value: string): string {
  if (value.length <= MAX_ACTIVITY_TEXT_CHARS) {
    return value;
  }
  return `${value.slice(0, MAX_ACTIVITY_TEXT_CHARS - 3)}...`;
}

function deriveHandoffTitle(
  explicitTitle: string | undefined,
  existing: SessionState | undefined,
  parent: SessionState | undefined,
  cwd: string,
  cachedProject: CachedProjectInfo | undefined,
): string {
  if (explicitTitle !== undefined && explicitTitle.trim().length > 0) {
    return explicitTitle.trim();
  }
  if (existing !== undefined && existing.title.trim().length > 0) {
    return existing.title;
  }
  if (parent !== undefined) {
    const parentTitle = parent.title.trim();
    if (parentTitle.startsWith('Handoff:')) {
      return parentTitle;
    }
    if (parentTitle.length > 0) {
      return `Handoff: ${parentTitle}`;
    }
    return `Handoff: ${parent.id}`;
  }
  return cachedProject?.title ?? (path.basename(cwd) || cwd);
}

function isTerminalSessionStatus(status: SessionStatus): boolean {
  switch (status) {
    case 'archived':
    case 'done':
    case 'error':
      return true;
    case 'running':
    case 'blocked':
    case 'idle':
      return false;
  }
}

function hasMeaningfulIngestChange(
  previous: SessionState | undefined,
  next: SessionState,
): boolean {
  return (
    previous?.status !== next.status ||
    previous.currentAction !== next.currentAction ||
    previous.cwd !== next.cwd ||
    previous.branch !== next.branch
  );
}

function formatApprovalResolutionAction(approval: ApprovalRequest): string {
  switch (approval.status) {
    case 'approved':
      return `Approval approved: ${approval.toolName}`;
    case 'rejected':
      return `Approval rejected: ${approval.toolName}`;
    case 'timeout':
      return `Approval timed out: ${approval.toolName}`;
    case 'pending':
      return `Waiting for approval: ${approval.toolName}`;
  }
}

/** Input payload for creating a new pending approval in DaemonStore. */
export interface CreatePendingApprovalInput {
  id: string;
  sessionId: string;
  cwd: string;
  toolName: string;
  toolInput: Record<string, unknown>;
}

/** Result returned when creating a pending approval. */
export interface CreatePendingApprovalResult {
  approval: ApprovalRequest;
  session: SessionState;
}

/** Input payload for resolving a pending approval in DaemonStore. */
export interface ResolveApprovalInput {
  status: ResolvedApprovalStatus;
  reason?: string;
}

/** Result returned when attempting to resolve an approval. */
export type ResolveApprovalResult =
  | { ok: true; approval: ApprovalRequest; session?: SessionState }
  | { ok: false; reason: 'not_found' | 'already_resolved' };

/** Input payload for recording a quick reply sent to a session. */
export interface RecordSessionReplyInput {
  message: string;
  output?: string;
}

/** Input payload for creating or linking a handoff child session. */
export interface CreateHandoffChildSessionInput {
  id: string;
  parentSessionId: string;
  cwd: string;
  summary: string;
  title?: string;
}

/** Options for constructing a DaemonStore instance. */
export interface DaemonStoreOptions {
  db: DaemonDatabase;
  now?: () => number;
  onEvent?: (event: WsEvent) => void;
  onSessionCwdChange?: (session: SessionState) => void;
  onSessionArchive?: (session: SessionState) => void;
}

/**
 * In-memory and SQLite-backed state store for sessions, approvals, and
 * project metadata enrichment.
 */
export class DaemonStore {
  private readonly db: DaemonDatabase;
  private readonly now: () => number;
  private readonly onEvent?: (event: WsEvent) => void;
  private readonly onSessionCwdChange?: (session: SessionState) => void;
  private readonly onSessionArchive?: (session: SessionState) => void;
  private readonly sessions = new Map<string, SessionState>();
  private readonly approvals = new Map<string, ApprovalRequest>();
  private readonly pendingApprovalsBySession = new Map<string, Set<string>>();
  private readonly lastHeartbeatAt = new Map<string, number>();
  private readonly lastHeartbeatSource = new Map<string, HeartbeatSource>();
  private readonly lastClientUpdatedAt = new Map<string, number>();
  private readonly probedGitCwds = new Map<string, string>();
  private projects = new Map<string, CachedProjectInfo>();

  constructor(options: DaemonStoreOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
    this.onSessionCwdChange = options.onSessionCwdChange;
    this.onSessionArchive = options.onSessionArchive;
  }

  /**
   * Restores persisted sessions and approvals from SQLite and enriches
   * sessions with metadata from Antigravity's projects.json cache.
   */
  hydrate(projectsCachePath: string): void {
    this.projects = loadProjectsCache(projectsCachePath);
    this.sessions.clear();
    this.approvals.clear();
    this.pendingApprovalsBySession.clear();
    this.lastHeartbeatAt.clear();
    this.lastHeartbeatSource.clear();
    this.lastClientUpdatedAt.clear();
    this.probedGitCwds.clear();

    const hydratedAt = this.now();
    const persistedSessions = this.db.listSessions();
    const enrichedToPersist: SessionState[] = [];

    for (const session of persistedSessions) {
      // listSessions() is ordered newest-first; keep the newest row if
      // legacy untrimmed IDs collapse to the same canonical session ID.
      if (this.sessions.has(session.id)) {
        continue;
      }

      const match = findMatchingProject(session.cwd, this.projects);
      let enriched = session;
      let changed = false;

      if (match) {
        const nextTitle =
          session.title.trim().length === 0 && match.title
            ? match.title
            : session.title;
        const nextRepoRoot = session.repoRoot ?? match.repoRoot;
        const nextBranch = session.branch ?? match.branch;

        if (
          nextTitle !== session.title ||
          nextRepoRoot !== session.repoRoot ||
          nextBranch !== session.branch
        ) {
          const candidate: SessionState = {
            ...session,
            title: nextTitle,
            dirtyFiles: [...session.dirtyFiles],
            conflictWithSessionIds: [...session.conflictWithSessionIds],
          };
          if (nextRepoRoot !== undefined) {
            candidate.repoRoot = nextRepoRoot;
          }
          if (nextBranch !== undefined) {
            candidate.branch = nextBranch;
          }
          enriched = candidate;
          changed = true;
        }
      }

      this.sessions.set(enriched.id, enriched);
      if (
        enriched.status !== 'archived' &&
        (session.isWorktree || session.repoRoot !== undefined)
      ) {
        this.probedGitCwds.set(enriched.id, path.resolve(enriched.cwd));
      }
      if (enriched.status === 'running') {
        this.lastHeartbeatAt.set(
          enriched.id,
          Math.min(normalizeTimestampMs(enriched.updatedAt), hydratedAt),
        );
      }
      if (changed) {
        enrichedToPersist.push(enriched);
      }
    }

    if (enrichedToPersist.length > 0) {
      this.db.runInTransaction(() => {
        for (const session of enrichedToPersist) {
          this.db.upsertSession(session);
        }
      });
    }

    const normalizedApprovals = this.db.normalizeLegacyApprovals();
    const prunedApprovalIds = new Set(this.db.pruneResolvedApprovals());
    for (const approval of normalizedApprovals) {
      if (approval.status !== 'pending' && prunedApprovalIds.has(approval.id)) {
        continue;
      }
      const existing = this.approvals.get(approval.id);
      if (
        existing === undefined ||
        (existing.status === 'pending' && approval.status !== 'pending')
      ) {
        this.setApproval(approval);
      }
    }
  }

  /** Returns the current sorted snapshot of all sessions and approvals. */
  getSnapshot(): GetSessionsResponse {
    const sessions = [...this.sessions.values()].sort(
      (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    );
    const approvals = [...this.approvals.values()].sort(
      (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id),
    );
    return { sessions, approvals };
  }

  /** Returns a single session by ID if tracked. */
  getSession(id: string): SessionState | undefined {
    const parsedId = sessionIdSchema.safeParse(id);
    if (!parsedId.success) {
      return undefined;
    }
    return this.sessions.get(parsedId.data);
  }

  /** Returns a single approval by ID if tracked. */
  getApproval(id: string): ApprovalRequest | undefined {
    const parsedId = approvalIdSchema.safeParse(id);
    if (!parsedId.success) {
      return undefined;
    }
    return this.approvals.get(parsedId.data);
  }

  /** Returns true if the session currently has any pending approvals. */
  hasPendingApproval(sessionId: string): boolean {
    const parsedId = sessionIdSchema.safeParse(sessionId);
    if (!parsedId.success) {
      return false;
    }
    return (this.pendingApprovalsBySession.get(parsedId.data)?.size ?? 0) > 0;
  }

  /**
   * Returns pending approvals sorted newest first, optionally filtered to a
   * single session ID.
   */
  getPendingApprovals(sessionId?: string): ApprovalRequest[] {
    let idSets: Iterable<Set<string>>;
    if (sessionId !== undefined) {
      const parsedId = sessionIdSchema.safeParse(sessionId);
      if (!parsedId.success) {
        return [];
      }
      const ids = this.pendingApprovalsBySession.get(parsedId.data);
      idSets = ids ? [ids] : [];
    } else {
      idSets = this.pendingApprovalsBySession.values();
    }

    const pending: ApprovalRequest[] = [];
    for (const ids of idSets) {
      for (const approvalId of ids) {
        const approval = this.approvals.get(approvalId);
        if (approval?.status === 'pending') {
          pending.push(approval);
        }
      }
    }
    return pending.sort(
      (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id),
    );
  }

  /** Returns all project entries loaded from projects.json. */
  getKnownProjects(): CachedProjectInfo[] {
    return [...this.projects.values()];
  }

  /**
   * Ingests a status heartbeat or partial update for a session, persists it
   * to SQLite, and broadcasts a SESSION_UPSERT event.
   */
  ingestStatus(input: IngestStatusRequest): SessionState {
    const receivedAt = this.now();
    const normalized = ingestStatusRequestSchema.parse(input);
    const heartbeatSource: HeartbeatSource =
      normalized.heartbeatSource ?? 'statusline';
    const existing = this.sessions.get(normalized.id);
    const clientUpdatedAt =
      normalized.updatedAt !== undefined
        ? normalizeTimestampMs(normalized.updatedAt)
        : undefined;

    if (existing !== undefined && clientUpdatedAt !== undefined) {
      const prevClientUpdatedAt = this.lastClientUpdatedAt.get(normalized.id);
      if (
        prevClientUpdatedAt !== undefined &&
        clientUpdatedAt < prevClientUpdatedAt
      ) {
        return existing;
      }
    }

    const cachedProject = findMatchingProject(normalized.cwd, this.projects);

    const resolvedTitle =
      normalized.title !== undefined && normalized.title.trim().length > 0
        ? normalized.title
        : existing && existing.title.trim().length > 0
          ? existing.title
          : (cachedProject?.title ??
            (path.basename(normalized.cwd) || normalized.cwd));

    const hasPendingApproval = this.hasPendingApproval(normalized.id);
    const resolvedStatus: SessionStatus =
      hasPendingApproval &&
      (normalized.status === undefined ||
        !isTerminalSessionStatus(normalized.status))
        ? 'blocked'
        : (normalized.status ??
          (existing?.status === 'blocked' ? 'blocked' : 'running'));

    const updatedAt = receivedAt;

    const resolvedCwd = path.resolve(normalized.cwd);
    const cwdChanged =
      existing !== undefined && path.resolve(existing.cwd) !== resolvedCwd;

    const dirtyFiles = normalized.dirtyFiles
      ? [...normalized.dirtyFiles]
      : existing && !cwdChanged
        ? [...existing.dirtyFiles]
        : [];
    const conflictWithSessionIds = existing
      ? [...existing.conflictWithSessionIds]
      : [];

    const session: SessionState = {
      id: normalized.id,
      title: resolvedTitle,
      cwd: normalized.cwd,
      isWorktree:
        normalized.isWorktree ??
        (!cwdChanged ? existing?.isWorktree : false) ??
        false,
      status: resolvedStatus,
      currentAction: normalized.currentAction ?? existing?.currentAction ?? '',
      contextUsagePct:
        normalized.contextUsagePct ?? existing?.contextUsagePct ?? 0,
      dirtyFiles,
      conflictWithSessionIds,
      updatedAt,
    };

    const hasProbedGitState =
      existing !== undefined &&
      !cwdChanged &&
      this.probedGitCwds.get(normalized.id) === resolvedCwd;
    const repoRoot = hasProbedGitState
      ? existing.repoRoot
      : (normalized.repoRoot ??
        (!cwdChanged ? existing?.repoRoot : undefined) ??
        cachedProject?.repoRoot);
    if (repoRoot !== undefined) {
      session.repoRoot = repoRoot;
    }

    const branch =
      normalized.branch ??
      (!cwdChanged ? existing?.branch : undefined) ??
      (!hasProbedGitState ? cachedProject?.branch : undefined);
    if (branch !== undefined) {
      session.branch = branch;
    }

    const tokenCount = normalized.tokenCount ?? existing?.tokenCount;
    if (tokenCount !== undefined) {
      session.tokenCount = tokenCount;
    }

    const parentSessionId =
      normalized.parentSessionId ?? existing?.parentSessionId;
    if (parentSessionId !== undefined) {
      session.parentSessionId = parentSessionId;
    }

    const conflictsMayHaveChanged =
      existing?.status !== session.status ||
      existing.cwd !== session.cwd ||
      existing.repoRoot !== session.repoRoot ||
      !stringArraysEqual(existing.dirtyFiles, session.dirtyFiles);

    const updatedPeers = conflictsMayHaveChanged
      ? this.recomputeConflictsForSession(session, receivedAt)
      : [];

    const meaningfulChange = hasMeaningfulIngestChange(existing, session);
    if (meaningfulChange || updatedPeers.length > 0) {
      const activityPayload: Record<string, unknown> = {
        status: session.status,
        currentAction: session.currentAction,
      };
      if (existing?.cwd !== session.cwd) {
        activityPayload.cwd = session.cwd;
      }
      if (session.branch !== undefined && existing?.branch !== session.branch) {
        activityPayload.branch = session.branch;
      }

      this.db.runInTransaction(() => {
        this.db.upsertSession(session);
        if (meaningfulChange) {
          this.db.appendActivity(
            session.id,
            'SESSION_INGEST',
            activityPayload,
            session.updatedAt,
          );
        }
        for (const peer of updatedPeers) {
          this.db.upsertSession(peer);
        }
      });
    } else {
      this.db.upsertSession(session);
    }

    this.sessions.set(session.id, session);
    if (cwdChanged || session.status === 'archived') {
      this.probedGitCwds.delete(session.id);
    }
    if (clientUpdatedAt !== undefined) {
      // Bound ordering key by daemon receipt time so future-skewed timestamps
      // cannot poison the out-of-order guard for subsequent real heartbeats.
      this.lastClientUpdatedAt.set(
        session.id,
        Math.min(clientUpdatedAt, receivedAt),
      );
    }
    if (session.status === 'running') {
      this.lastHeartbeatAt.set(session.id, receivedAt);
    } else {
      this.lastHeartbeatAt.delete(session.id);
    }
    if (session.status === 'archived') {
      this.lastHeartbeatSource.delete(session.id);
    } else {
      this.lastHeartbeatSource.set(session.id, heartbeatSource);
    }
    this.emit({ type: 'SESSION_UPSERT', payload: session });
    for (const peer of updatedPeers) {
      this.sessions.set(peer.id, peer);
      this.emit({ type: 'SESSION_UPSERT', payload: peer });
    }

    if (
      session.status !== 'archived' &&
      (!existing ||
        existing.status === 'archived' ||
        path.resolve(existing.cwd) !== path.resolve(session.cwd))
    ) {
      this.onSessionCwdChange?.(session);
    } else if (
      session.status === 'archived' &&
      existing?.status !== 'archived'
    ) {
      this.onSessionArchive?.(session);
    }

    return session;
  }

  /**
   * Applies Git probe results keyed by canonicalized `cwd`, recomputes
   * symmetric dirty-file conflicts across active sessions, and persists
   * only sessions whose Git metadata or conflict lists changed.
   */
  applyGitProbeResults(
    resultsByCwd: ReadonlyMap<string, GitProbeResult>,
  ): SessionState[] {
    if (resultsByCwd.size === 0) {
      return [];
    }

    const candidates = new Map<string, SessionState>();
    const probedGitCwdUpdates: Array<[string, string]> = [];
    for (const [id, session] of this.sessions.entries()) {
      if (session.status === 'archived') {
        candidates.set(id, session);
        continue;
      }

      const resolvedCwd = path.resolve(session.cwd);
      const probe = resultsByCwd.get(resolvedCwd);
      if (!probe) {
        candidates.set(id, session);
        continue;
      }

      switch (probe.kind) {
        case 'error': {
          candidates.set(id, session);
          break;
        }
        case 'git': {
          probedGitCwdUpdates.push([id, resolvedCwd]);
          const next: SessionState = {
            ...session,
            isWorktree: probe.isWorktree,
            dirtyFiles: [...probe.dirtyFiles],
            conflictWithSessionIds: [...session.conflictWithSessionIds],
          };
          if (probe.repoRoot !== undefined) {
            next.repoRoot = probe.repoRoot;
          } else {
            delete next.repoRoot;
          }
          if (probe.branch !== undefined) {
            next.branch = probe.branch;
          } else {
            delete next.branch;
          }
          candidates.set(id, next);
          break;
        }
        case 'not_git':
        case 'invalid_cwd': {
          probedGitCwdUpdates.push([id, resolvedCwd]);
          const notGit: SessionState = {
            ...session,
            isWorktree: false,
            dirtyFiles: [],
            conflictWithSessionIds: [...session.conflictWithSessionIds],
          };
          delete notGit.repoRoot;
          delete notGit.branch;
          candidates.set(id, notGit);
          break;
        }
      }
    }

    const conflictsById = computeSessionConflicts(candidates.values());
    const timestamp = this.now();
    const changedSessions: SessionState[] = [];

    for (const [id, candidate] of candidates.entries()) {
      const previous = this.sessions.get(id);
      if (!previous) {
        continue;
      }

      const nextConflicts = conflictsById.get(id) ?? [];
      const changed =
        previous.repoRoot !== candidate.repoRoot ||
        previous.branch !== candidate.branch ||
        previous.isWorktree !== candidate.isWorktree ||
        !stringArraysEqual(previous.dirtyFiles, candidate.dirtyFiles) ||
        !stringArraysEqual(previous.conflictWithSessionIds, nextConflicts);

      if (!changed) {
        continue;
      }

      changedSessions.push({
        ...candidate,
        conflictWithSessionIds: nextConflicts,
        updatedAt: timestamp,
      });
    }

    const applyProbedGitCwdUpdates = (): void => {
      for (const [id, probedCwd] of probedGitCwdUpdates) {
        this.probedGitCwds.set(id, probedCwd);
      }
    };

    if (changedSessions.length === 0) {
      applyProbedGitCwdUpdates();
      return [];
    }

    this.db.runInTransaction(() => {
      for (const session of changedSessions) {
        this.db.upsertSession(session);
      }
    });

    applyProbedGitCwdUpdates();
    for (const session of changedSessions) {
      this.sessions.set(session.id, session);
      this.emit({ type: 'SESSION_UPSERT', payload: session });
    }

    return changedSessions;
  }

  /**
   * Archives a session by ID, clears conflict links on any peer sessions,
   * persists the changes, and emits SESSION_UPSERT events.
   */
  archiveSession(id: string): SessionState | undefined {
    const parsedId = sessionIdSchema.safeParse(id);
    if (!parsedId.success) {
      return undefined;
    }
    const normalizedId = parsedId.data;
    const existing = this.sessions.get(normalizedId);
    if (!existing) {
      return undefined;
    }

    const timestamp = this.now();
    const archived: SessionState = {
      ...existing,
      status: 'archived',
      dirtyFiles: [...existing.dirtyFiles],
      conflictWithSessionIds: [],
      updatedAt: timestamp,
    };

    const updatedPeers: SessionState[] = [];
    for (const peer of this.sessions.values()) {
      if (
        peer.id !== normalizedId &&
        peer.conflictWithSessionIds.includes(normalizedId)
      ) {
        const updatedPeer: SessionState = {
          ...peer,
          dirtyFiles: [...peer.dirtyFiles],
          conflictWithSessionIds: peer.conflictWithSessionIds.filter(
            (conflictId) => conflictId !== normalizedId,
          ),
          updatedAt: timestamp,
        };
        updatedPeers.push(updatedPeer);
      }
    }

    this.db.runInTransaction(() => {
      this.db.upsertSession(archived);
      this.db.appendActivity(
        archived.id,
        'SESSION_ARCHIVED',
        { previousStatus: existing.status },
        timestamp,
      );
      for (const peer of updatedPeers) {
        this.db.upsertSession(peer);
      }
    });

    this.sessions.set(archived.id, archived);
    this.lastHeartbeatAt.delete(archived.id);
    this.lastHeartbeatSource.delete(archived.id);
    this.lastClientUpdatedAt.delete(archived.id);
    this.probedGitCwds.delete(archived.id);
    this.emit({ type: 'SESSION_UPSERT', payload: archived });
    for (const peer of updatedPeers) {
      this.sessions.set(peer.id, peer);
      this.emit({ type: 'SESSION_UPSERT', payload: peer });
    }

    if (existing.status !== 'archived') {
      this.onSessionArchive?.(archived);
    }

    return archived;
  }

  /**
   * Records a successful quick-reply invocation on a session, refreshing
   * `updatedAt` without clobbering `blocked` status or Git metadata, and
   * appending a `SESSION_REPLY` activity log entry.
   */
  recordSessionReply(
    sessionId: string,
    input: RecordSessionReplyInput,
  ): SessionState | undefined {
    const parsedId = sessionIdSchema.safeParse(sessionId);
    if (!parsedId.success) {
      return undefined;
    }
    const existing = this.sessions.get(parsedId.data);
    if (!existing) {
      return undefined;
    }

    const timestamp = this.now();
    const updated: SessionState = {
      ...existing,
      dirtyFiles: [...existing.dirtyFiles],
      conflictWithSessionIds: [...existing.conflictWithSessionIds],
      updatedAt: timestamp,
    };

    const activityPayload: Record<string, unknown> = {
      message: truncateActivityText(input.message),
    };
    if (input.output !== undefined && input.output.length > 0) {
      activityPayload.output = truncateActivityText(input.output);
    }

    this.db.runInTransaction(() => {
      this.db.upsertSession(updated);
      this.db.appendActivity(
        updated.id,
        'SESSION_REPLY',
        activityPayload,
        timestamp,
      );
    });

    this.sessions.set(updated.id, updated);
    this.emit({ type: 'SESSION_UPSERT', payload: updated });
    return updated;
  }

  /**
   * Creates or safely merges a child session produced by a handoff, linking
   * `parentSessionId`, logging parent/child activities, broadcasting
   * `SESSION_UPSERT`, and scheduling a Git probe on `cwd`.
   */
  createHandoffChildSession(
    input: CreateHandoffChildSessionInput,
  ): SessionState {
    const childId = sessionIdSchema.parse(input.id);
    const parentId = sessionIdSchema.parse(input.parentSessionId);
    const timestamp = this.now();
    const existing = this.sessions.get(childId);
    const parent = this.sessions.get(parentId);
    const cachedProject = findMatchingProject(input.cwd, this.projects);
    const resolvedCwd = path.resolve(input.cwd);
    const sameCwdAsParent =
      parent !== undefined && path.resolve(parent.cwd) === resolvedCwd;

    const title = deriveHandoffTitle(
      input.title,
      existing,
      parent,
      input.cwd,
      cachedProject,
    );

    const child: SessionState = existing
      ? {
          ...existing,
          title,
          dirtyFiles: [...existing.dirtyFiles],
          conflictWithSessionIds: [...existing.conflictWithSessionIds],
          parentSessionId: parentId,
          updatedAt: timestamp,
        }
      : {
          id: childId,
          title,
          cwd: input.cwd,
          isWorktree: sameCwdAsParent ? parent.isWorktree : false,
          status: 'running',
          currentAction: 'Handed off from parent session',
          contextUsagePct: 0,
          dirtyFiles: [],
          conflictWithSessionIds: [],
          parentSessionId: parentId,
          updatedAt: timestamp,
        };

    const inheritedRepoRoot =
      child.repoRoot ??
      (sameCwdAsParent ? parent.repoRoot : cachedProject?.repoRoot);
    if (inheritedRepoRoot !== undefined) {
      child.repoRoot = inheritedRepoRoot;
    }

    const inheritedBranch =
      child.branch ?? (sameCwdAsParent ? parent.branch : cachedProject?.branch);
    if (inheritedBranch !== undefined) {
      child.branch = inheritedBranch;
    }

    const updatedPeers =
      existing !== undefined || child.dirtyFiles.length > 0
        ? this.recomputeConflictsForSession(child, timestamp)
        : [];

    const truncatedSummary = truncateActivityText(input.summary);
    this.db.runInTransaction(() => {
      this.db.upsertSession(child);
      for (const peer of updatedPeers) {
        this.db.upsertSession(peer);
      }
      this.db.appendActivity(
        child.id,
        'SESSION_HANDOFF_CREATED',
        {
          parentSessionId: parentId,
          cwd: child.cwd,
          summary: truncatedSummary,
        },
        timestamp,
      );
      this.db.appendActivity(
        parentId,
        'SESSION_HANDOFF',
        {
          childSessionId: child.id,
          targetCwd: child.cwd,
          summary: truncatedSummary,
        },
        timestamp,
      );
    });

    this.sessions.set(child.id, child);
    for (const peer of updatedPeers) {
      this.sessions.set(peer.id, peer);
    }
    if (child.status === 'running') {
      this.lastHeartbeatAt.set(child.id, timestamp);
    }

    this.emit({ type: 'SESSION_UPSERT', payload: child });
    for (const peer of updatedPeers) {
      this.emit({ type: 'SESSION_UPSERT', payload: peer });
    }
    this.onSessionCwdChange?.(child);

    return child;
  }

  /**
   * Creates a pending approval request, transitions (or initializes) its
   * session to blocked, persists both in SQLite, and emits WS events.
   */
  createPendingApproval(
    input: CreatePendingApprovalInput,
  ): CreatePendingApprovalResult {
    const timestamp = this.now();
    const approval = approvalRequestSchema.parse({
      id: input.id,
      sessionId: input.sessionId,
      cwd: input.cwd,
      toolName: input.toolName,
      toolInput: structuredClone(input.toolInput),
      status: 'pending',
      createdAt: timestamp,
    });

    if (this.approvals.has(approval.id)) {
      throw new Error(`Approval "${approval.id}" already exists`);
    }

    const existingSession = this.sessions.get(approval.sessionId);
    const waitingAction = `Waiting for approval: ${approval.toolName}`;
    let session: SessionState;

    if (existingSession) {
      session = {
        ...existingSession,
        dirtyFiles: [...existingSession.dirtyFiles],
        conflictWithSessionIds: [...existingSession.conflictWithSessionIds],
        status: 'blocked',
        currentAction: waitingAction,
        updatedAt: timestamp,
      };
    } else {
      const cachedProject = findMatchingProject(approval.cwd, this.projects);
      session = {
        id: approval.sessionId,
        title:
          cachedProject?.title ?? (path.basename(approval.cwd) || approval.cwd),
        cwd: approval.cwd,
        isWorktree: false,
        status: 'blocked',
        currentAction: waitingAction,
        contextUsagePct: 0,
        dirtyFiles: [],
        conflictWithSessionIds: [],
        updatedAt: timestamp,
      };
      if (cachedProject?.repoRoot !== undefined) {
        session.repoRoot = cachedProject.repoRoot;
      }
      if (cachedProject?.branch !== undefined) {
        session.branch = cachedProject.branch;
      }
    }

    const wasArchived = existingSession?.status === 'archived';
    const updatedPeers = wasArchived
      ? this.recomputeConflictsForSession(session, timestamp)
      : [];

    this.db.runInTransaction(() => {
      this.db.upsertSession(session);
      for (const peer of updatedPeers) {
        this.db.upsertSession(peer);
      }
      this.db.upsertApproval(approval);
      this.db.appendActivity(
        session.id,
        'APPROVAL_CREATED',
        {
          approvalId: approval.id,
          toolName: approval.toolName,
          cwd: approval.cwd,
        },
        timestamp,
      );
    });

    this.sessions.set(session.id, session);
    for (const peer of updatedPeers) {
      this.sessions.set(peer.id, peer);
    }
    this.lastHeartbeatAt.delete(session.id);
    this.setApproval(approval);

    this.emit({ type: 'SESSION_UPSERT', payload: session });
    for (const peer of updatedPeers) {
      this.emit({ type: 'SESSION_UPSERT', payload: peer });
    }
    this.emit({ type: 'APPROVAL_CREATED', payload: approval });

    if (!existingSession || wasArchived) {
      this.onSessionCwdChange?.(session);
    }

    return { approval, session };
  }

  /**
   * Transitions a pending approval to a resolved status, unblocks its session
   * when no other pending approvals remain, persists in SQLite, and emits
   * WS events.
   */
  resolveApproval(
    id: string,
    resolution: ResolveApprovalInput,
  ): ResolveApprovalResult {
    const parsedId = approvalIdSchema.safeParse(id);
    if (!parsedId.success) {
      return { ok: false, reason: 'not_found' };
    }

    const existing = this.approvals.get(parsedId.data);
    if (!existing) {
      return { ok: false, reason: 'not_found' };
    }
    if (existing.status !== 'pending') {
      return { ok: false, reason: 'already_resolved' };
    }

    const resolvedStatus = resolvedApprovalStatusSchema.parse(
      resolution.status,
    );
    const timestamp = this.now();

    const resolvedApproval: ApprovalRequest = {
      id: existing.id,
      sessionId: existing.sessionId,
      cwd: existing.cwd,
      toolName: existing.toolName,
      toolInput: structuredClone(existing.toolInput),
      status: resolvedStatus,
      createdAt: existing.createdAt,
    };
    if (resolution.reason !== undefined) {
      resolvedApproval.reason = resolution.reason;
    }

    let nextPending: ApprovalRequest | undefined;
    const sessionPendingIds = this.pendingApprovalsBySession.get(
      existing.sessionId,
    );
    if (sessionPendingIds) {
      for (const candidateId of sessionPendingIds) {
        if (candidateId === existing.id) {
          continue;
        }
        const candidate = this.approvals.get(candidateId);
        if (candidate?.status !== 'pending') {
          continue;
        }
        if (
          nextPending === undefined ||
          candidate.createdAt < nextPending.createdAt
        ) {
          nextPending = candidate;
        }
      }
    }

    const existingSession = this.sessions.get(existing.sessionId);
    let updatedSession: SessionState | undefined;
    if (existingSession?.status === 'blocked') {
      if (nextPending !== undefined) {
        updatedSession = {
          ...existingSession,
          dirtyFiles: [...existingSession.dirtyFiles],
          conflictWithSessionIds: [...existingSession.conflictWithSessionIds],
          status: 'blocked',
          currentAction: `Waiting for approval: ${nextPending.toolName}`,
          updatedAt: timestamp,
        };
      } else {
        updatedSession = {
          ...existingSession,
          dirtyFiles: [...existingSession.dirtyFiles],
          conflictWithSessionIds: [...existingSession.conflictWithSessionIds],
          status: 'running',
          currentAction: formatApprovalResolutionAction(resolvedApproval),
          updatedAt: timestamp,
        };
      }
    }

    const activityPayload: Record<string, unknown> = {
      approvalId: resolvedApproval.id,
      status: resolvedApproval.status,
      toolName: resolvedApproval.toolName,
    };
    if (resolvedApproval.reason !== undefined) {
      activityPayload.reason = resolvedApproval.reason;
    }

    let prunedApprovalIds: string[] = [];
    this.db.runInTransaction(() => {
      prunedApprovalIds = this.db.upsertApproval(resolvedApproval);
      if (updatedSession) {
        this.db.upsertSession(updatedSession);
      }
      this.db.appendActivity(
        resolvedApproval.sessionId,
        'APPROVAL_RESOLVED',
        activityPayload,
        timestamp,
      );
    });

    this.setApproval(resolvedApproval);
    for (const prunedId of prunedApprovalIds) {
      const candidate = this.approvals.get(prunedId);
      if (candidate && candidate.status !== 'pending') {
        this.approvals.delete(prunedId);
      }
    }
    if (updatedSession) {
      this.sessions.set(updatedSession.id, updatedSession);
      if (updatedSession.status === 'running') {
        this.lastHeartbeatAt.set(updatedSession.id, timestamp);
      } else {
        this.lastHeartbeatAt.delete(updatedSession.id);
      }
    }

    this.emit({ type: 'APPROVAL_RESOLVED', payload: resolvedApproval });
    if (updatedSession) {
      this.emit({ type: 'SESSION_UPSERT', payload: updatedSession });
    }

    return updatedSession
      ? { ok: true, approval: resolvedApproval, session: updatedSession }
      : { ok: true, approval: resolvedApproval };
  }

  /**
   * Downgrades running sessions that have not received a heartbeat within
   * their source-appropriate idle timeout to idle status.
   */
  downgradeStaleRunningSessions(
    idleTimeoutMs: number,
    lifecycleIdleTimeoutMs: number = idleTimeoutMs,
  ): SessionState[] {
    const timestamp = this.now();
    const downgraded: Array<{
      session: SessionState;
      effectiveTimeoutMs: number;
      heartbeatSource: HeartbeatSource;
    }> = [];

    for (const session of this.sessions.values()) {
      if (session.status === 'running') {
        const heartbeatSource =
          this.lastHeartbeatSource.get(session.id) ?? 'statusline';
        const effectiveTimeoutMs =
          heartbeatSource === 'lifecycle'
            ? lifecycleIdleTimeoutMs
            : idleTimeoutMs;
        const lastSeenAt =
          this.lastHeartbeatAt.get(session.id) ??
          Math.min(normalizeTimestampMs(session.updatedAt), timestamp);
        if (timestamp - lastSeenAt >= effectiveTimeoutMs) {
          downgraded.push({
            session: {
              ...session,
              dirtyFiles: [...session.dirtyFiles],
              conflictWithSessionIds: [...session.conflictWithSessionIds],
              status: 'idle',
              updatedAt: timestamp,
            },
            effectiveTimeoutMs,
            heartbeatSource,
          });
        }
      }
    }

    if (downgraded.length === 0) {
      return [];
    }

    this.db.runInTransaction(() => {
      for (const entry of downgraded) {
        this.db.upsertSession(entry.session);
        this.db.appendActivity(
          entry.session.id,
          'SESSION_IDLE_TIMEOUT',
          {
            idleTimeoutMs: entry.effectiveTimeoutMs,
            heartbeatSource: entry.heartbeatSource,
          },
          timestamp,
        );
      }
    });

    const downgradedSessions: SessionState[] = [];
    for (const entry of downgraded) {
      this.sessions.set(entry.session.id, entry.session);
      this.lastHeartbeatAt.delete(entry.session.id);
      this.lastClientUpdatedAt.delete(entry.session.id);
      this.emit({ type: 'SESSION_UPSERT', payload: entry.session });
      downgradedSessions.push(entry.session);
    }

    return downgradedSessions;
  }

  /**
   * Idempotently seeds realistic mock sessions and a pending approval for
   * dashboard development and debugging.
   */
  seedMockData(): DebugMockResponse {
    const timestamp = this.now();

    const mockSessions: SessionState[] = [
      {
        id: 'mock-session-auth',
        title: 'acme-api (OAuth Refresh)',
        cwd: '/workspace/acme-api',
        repoRoot: '/workspace/acme-api',
        branch: 'feat/oauth-refresh',
        isWorktree: false,
        status: 'running',
        currentAction: 'Running auth integration tests',
        contextUsagePct: 48,
        tokenCount: 61_440,
        dirtyFiles: ['src/auth/session.ts', 'src/auth/tokens.ts'],
        conflictWithSessionIds: ['mock-session-billing'],
        updatedAt: timestamp,
      },
      {
        id: 'mock-session-billing',
        title: 'acme-api (Webhook Idempotency)',
        cwd: '/workspace/acme-api-wt-billing',
        repoRoot: '/workspace/acme-api',
        branch: 'feat/webhook-idempotency',
        isWorktree: true,
        status: 'blocked',
        currentAction: 'Waiting for approval: pnpm db:migrate --force',
        contextUsagePct: 81,
        tokenCount: 103_680,
        dirtyFiles: ['src/auth/session.ts', 'src/billing/webhook.ts'],
        conflictWithSessionIds: ['mock-session-auth'],
        updatedAt: timestamp - 1_000,
      },
      {
        id: 'mock-session-docs',
        title: 'acme-web (Docs Migration)',
        cwd: '/workspace/acme-web',
        repoRoot: '/workspace/acme-web',
        branch: 'docs/v2-migration',
        isWorktree: false,
        status: 'idle',
        currentAction: 'Waiting for next prompt',
        contextUsagePct: 92,
        tokenCount: 117_760,
        dirtyFiles: ['docs/migration.md'],
        conflictWithSessionIds: [],
        parentSessionId: 'mock-session-auth',
        updatedAt: timestamp - 20_000,
      },
    ];

    const mockApproval: ApprovalRequest = {
      id: MOCK_APPROVAL_ID,
      sessionId: 'mock-session-billing',
      cwd: '/workspace/acme-api-wt-billing',
      toolName: 'run_command',
      toolInput: { command: 'pnpm db:migrate --force' },
      status: 'pending',
      createdAt: timestamp,
    };

    this.db.runInTransaction(() => {
      for (const session of mockSessions) {
        this.db.upsertSession(session);
        this.db.appendActivity(
          session.id,
          'DEBUG_MOCK_SEED',
          { status: session.status },
          timestamp,
        );
      }
      this.db.upsertApproval(mockApproval);
    });

    for (const session of mockSessions) {
      this.sessions.set(session.id, session);
      this.lastHeartbeatSource.delete(session.id);
      this.lastClientUpdatedAt.delete(session.id);
      this.probedGitCwds.delete(session.id);
      if (session.status === 'running') {
        this.lastHeartbeatAt.set(session.id, timestamp);
      } else {
        this.lastHeartbeatAt.delete(session.id);
      }
      this.emit({ type: 'SESSION_UPSERT', payload: session });
    }

    this.setApproval(mockApproval);
    this.emit({ type: 'APPROVAL_CREATED', payload: mockApproval });

    return {
      ok: true,
      sessions: mockSessions,
      approvals: [mockApproval],
    };
  }

  private setApproval(approval: ApprovalRequest): void {
    const previous = this.approvals.get(approval.id);
    if (previous?.status === 'pending') {
      this.removePendingApprovalIndex(previous.sessionId, previous.id);
    }
    this.approvals.set(approval.id, approval);
    if (approval.status === 'pending') {
      this.addPendingApprovalIndex(approval.sessionId, approval.id);
    }
  }

  private addPendingApprovalIndex(sessionId: string, approvalId: string): void {
    let sessionIds = this.pendingApprovalsBySession.get(sessionId);
    if (!sessionIds) {
      sessionIds = new Set<string>();
      this.pendingApprovalsBySession.set(sessionId, sessionIds);
    }
    sessionIds.add(approvalId);
  }

  private removePendingApprovalIndex(
    sessionId: string,
    approvalId: string,
  ): void {
    const sessionIds = this.pendingApprovalsBySession.get(sessionId);
    if (!sessionIds) {
      return;
    }
    sessionIds.delete(approvalId);
    if (sessionIds.size === 0) {
      this.pendingApprovalsBySession.delete(sessionId);
    }
  }

  private recomputeConflictsForSession(
    session: SessionState,
    timestamp: number,
  ): SessionState[] {
    const nextSessions = new Map(this.sessions);
    nextSessions.set(session.id, session);
    const conflictsById = computeSessionConflicts(nextSessions.values());
    session.conflictWithSessionIds = conflictsById.get(session.id) ?? [];

    const updatedPeers: SessionState[] = [];
    for (const peer of this.sessions.values()) {
      if (peer.id === session.id) {
        continue;
      }
      const nextPeerConflicts = conflictsById.get(peer.id) ?? [];
      if (!stringArraysEqual(peer.conflictWithSessionIds, nextPeerConflicts)) {
        updatedPeers.push({
          ...peer,
          dirtyFiles: [...peer.dirtyFiles],
          conflictWithSessionIds: nextPeerConflicts,
          updatedAt: timestamp,
        });
      }
    }
    return updatedPeers;
  }

  private emit(event: WsEvent): void {
    this.onEvent?.(event);
  }
}
