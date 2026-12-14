import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  type ApprovalRequest,
  type SessionState,
  approvalRequestSchema,
  sessionIdSchema,
  sessionStateSchema,
} from '@agy-deck/shared';

/** Default maximum activity_log rows retained per session. */
export const DEFAULT_MAX_ACTIVITY_PER_SESSION = 200;

/** Default maximum activity_log rows retained globally across all sessions. */
export const DEFAULT_MAX_ACTIVITY_TOTAL = 5_000;

/** Default maximum resolved approval rows retained in SQLite. */
export const DEFAULT_MAX_RESOLVED_APPROVALS = 500;

/** Options for configuring DaemonDatabase retention limits. */
export interface DaemonDatabaseOptions {
  maxActivityPerSession?: number;
  maxActivityTotal?: number;
  maxResolvedApprovals?: number;
}

/** Persisted activity audit entry stored in SQLite. */
export interface ActivityLogEntry {
  id: number;
  sessionId: string;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

interface SessionRow {
  id: string;
  title: string;
  cwd: string;
  repo_root: string | null;
  branch: string | null;
  is_worktree: number;
  status: string;
  current_action: string;
  context_usage_pct: number;
  token_count: number | null;
  dirty_files: string;
  conflict_with_session_ids: string;
  parent_session_id: string | null;
  updated_at: number;
}

interface ApprovalRow {
  id: string;
  session_id: string;
  cwd: string;
  tool_name: string;
  tool_input: string;
  status: string;
  reason: string | null;
  created_at: number;
}

interface MappedApprovalRow {
  readonly rawId: string;
  readonly rawSessionId: string;
  readonly approval: ApprovalRequest;
}

interface CollectedApprovals {
  readonly approvals: ApprovalRequest[];
  readonly rawIdsToDelete: string[];
  readonly winnersToUpsert: ApprovalRequest[];
}

interface ActivityRow {
  id: number;
  session_id: string;
  event_type: string;
  payload: string;
  created_at: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  cwd TEXT NOT NULL,
  repo_root TEXT,
  branch TEXT,
  is_worktree INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  current_action TEXT NOT NULL DEFAULT '',
  context_usage_pct REAL NOT NULL DEFAULT 0,
  token_count INTEGER,
  dirty_files TEXT NOT NULL DEFAULT '[]',
  conflict_with_session_ids TEXT NOT NULL DEFAULT '[]',
  parent_session_id TEXT,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_updated_at
  ON sessions (updated_at DESC);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_input TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_approvals_session_id
  ON approvals (session_id);

CREATE INDEX IF NOT EXISTS idx_approvals_status
  ON approvals (status);

CREATE INDEX IF NOT EXISTS idx_approvals_resolved_created_id
  ON approvals (created_at DESC, id ASC)
  WHERE status != 'pending';

CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activity_log_session_created
  ON activity_log (session_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_activity_log_created_id
  ON activity_log (created_at DESC, id DESC);
`;

function validatePositiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(
      `${name} must be a positive integer, got ${String(value)}`,
    );
  }
  return value;
}

function parseJsonSafe(raw: string, context: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    console.warn(`[daemon] Failed to parse JSON for ${context}:`, error);
    return undefined;
  }
}

function mapSessionRow(row: SessionRow): SessionState | undefined {
  const dirtyFiles = parseJsonSafe(
    row.dirty_files,
    `session "${row.id}" dirty_files`,
  );
  const conflictIds = parseJsonSafe(
    row.conflict_with_session_ids,
    `session "${row.id}" conflict_with_session_ids`,
  );

  const candidate: Record<string, unknown> = {
    id: row.id,
    title: row.title,
    cwd: row.cwd,
    isWorktree: row.is_worktree === 1,
    status: row.status,
    currentAction: row.current_action,
    contextUsagePct: row.context_usage_pct,
    dirtyFiles,
    conflictWithSessionIds: conflictIds,
    updatedAt: row.updated_at,
  };

  if (row.repo_root !== null) {
    candidate.repoRoot = row.repo_root;
  }
  if (row.branch !== null) {
    candidate.branch = row.branch;
  }
  if (row.token_count !== null) {
    candidate.tokenCount = row.token_count;
  }
  if (row.parent_session_id !== null) {
    candidate.parentSessionId = row.parent_session_id;
  }

  const parsed = sessionStateSchema.safeParse(candidate);
  if (!parsed.success) {
    console.warn(
      `[daemon] Skipping malformed session row "${row.id}":`,
      parsed.error.flatten(),
    );
    return undefined;
  }
  return parsed.data;
}

function mapApprovalRow(row: ApprovalRow): ApprovalRequest | undefined {
  const toolInput = parseJsonSafe(
    row.tool_input,
    `approval "${row.id}" tool_input`,
  );

  const candidate: Record<string, unknown> = {
    id: row.id,
    sessionId: row.session_id,
    cwd: row.cwd,
    toolName: row.tool_name,
    toolInput,
    status: row.status,
    createdAt: row.created_at,
  };

  if (row.reason !== null) {
    candidate.reason = row.reason;
  }

  const parsed = approvalRequestSchema.safeParse(candidate);
  if (!parsed.success) {
    console.warn(
      `[daemon] Skipping malformed approval row "${row.id}":`,
      parsed.error.flatten(),
    );
    return undefined;
  }
  return parsed.data;
}

function shouldPreferApprovalCandidate(
  candidate: MappedApprovalRow,
  current: MappedApprovalRow,
): boolean {
  const candidateResolved = candidate.approval.status !== 'pending';
  const currentResolved = current.approval.status !== 'pending';
  if (candidateResolved !== currentResolved) {
    return candidateResolved;
  }

  if (candidate.approval.createdAt !== current.approval.createdAt) {
    return candidate.approval.createdAt > current.approval.createdAt;
  }

  const candidateCanonicalId = candidate.rawId === candidate.approval.id;
  const currentCanonicalId = current.rawId === current.approval.id;
  if (candidateCanonicalId !== currentCanonicalId) {
    return candidateCanonicalId;
  }

  const candidateCanonicalSessionId =
    candidate.rawSessionId === candidate.approval.sessionId;
  const currentCanonicalSessionId =
    current.rawSessionId === current.approval.sessionId;
  if (candidateCanonicalSessionId !== currentCanonicalSessionId) {
    return candidateCanonicalSessionId;
  }

  return false;
}

function collectCanonicalApprovals(rows: ApprovalRow[]): CollectedApprovals {
  const winnersById = new Map<string, MappedApprovalRow>();
  const rawIdsToDelete: string[] = [];

  for (const row of rows) {
    const approval = mapApprovalRow(row);
    if (!approval) {
      continue;
    }

    const mapped: MappedApprovalRow = {
      rawId: row.id,
      rawSessionId: row.session_id,
      approval,
    };

    if (row.id !== approval.id) {
      rawIdsToDelete.push(row.id);
    }

    const existing = winnersById.get(approval.id);
    if (!existing || shouldPreferApprovalCandidate(mapped, existing)) {
      winnersById.set(approval.id, mapped);
    }
  }

  const approvals: ApprovalRequest[] = [];
  const winnersToUpsert: ApprovalRequest[] = [];
  for (const winner of winnersById.values()) {
    approvals.push(winner.approval);
    if (
      winner.rawId !== winner.approval.id ||
      winner.rawSessionId !== winner.approval.sessionId
    ) {
      winnersToUpsert.push(winner.approval);
    }
  }

  approvals.sort(
    (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id),
  );

  return { approvals, rawIdsToDelete, winnersToUpsert };
}

/** SQLite persistence layer for sessions, approvals, and activity logs. */
export class DaemonDatabase {
  private readonly db: Database.Database;
  private readonly maxActivityPerSession: number;
  private readonly maxActivityTotal: number;
  private readonly maxResolvedApprovals: number;
  private readonly upsertSessionStmt: Database.Statement;
  private readonly getSessionStmt: Database.Statement;
  private readonly listSessionsStmt: Database.Statement;
  private readonly upsertApprovalStmt: Database.Statement;
  private readonly deleteApprovalByRawIdStmt: Database.Statement;
  private readonly pruneResolvedApprovalsStmt: Database.Statement;
  private readonly listApprovalsStmt: Database.Statement;
  private readonly insertActivityStmt: Database.Statement;
  private readonly pruneSessionActivityStmt: Database.Statement;
  private readonly pruneGlobalActivityStmt: Database.Statement;
  private readonly listActivityStmt: Database.Statement;

  constructor(dbPath: string, options: DaemonDatabaseOptions = {}) {
    this.maxActivityPerSession = validatePositiveInt(
      options.maxActivityPerSession ?? DEFAULT_MAX_ACTIVITY_PER_SESSION,
      'maxActivityPerSession',
    );
    this.maxActivityTotal = validatePositiveInt(
      options.maxActivityTotal ?? DEFAULT_MAX_ACTIVITY_TOTAL,
      'maxActivityTotal',
    );
    this.maxResolvedApprovals = validatePositiveInt(
      options.maxResolvedApprovals ?? DEFAULT_MAX_RESOLVED_APPROVALS,
      'maxResolvedApprovals',
    );

    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.db = new Database(dbPath);
    try {
      if (dbPath !== ':memory:') {
        this.db.pragma('journal_mode = WAL');
      }
      this.db.pragma('foreign_keys = ON');
      this.db.exec(SCHEMA_SQL);

      this.upsertSessionStmt = this.db.prepare(`
      INSERT INTO sessions (
        id,
        title,
        cwd,
        repo_root,
        branch,
        is_worktree,
        status,
        current_action,
        context_usage_pct,
        token_count,
        dirty_files,
        conflict_with_session_ids,
        parent_session_id,
        updated_at
      ) VALUES (
        @id,
        @title,
        @cwd,
        @repo_root,
        @branch,
        @is_worktree,
        @status,
        @current_action,
        @context_usage_pct,
        @token_count,
        @dirty_files,
        @conflict_with_session_ids,
        @parent_session_id,
        @updated_at
      )
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        cwd = excluded.cwd,
        repo_root = excluded.repo_root,
        branch = excluded.branch,
        is_worktree = excluded.is_worktree,
        status = excluded.status,
        current_action = excluded.current_action,
        context_usage_pct = excluded.context_usage_pct,
        token_count = excluded.token_count,
        dirty_files = excluded.dirty_files,
        conflict_with_session_ids = excluded.conflict_with_session_ids,
        parent_session_id = excluded.parent_session_id,
        updated_at = excluded.updated_at
    `);

      this.getSessionStmt = this.db.prepare(
        'SELECT * FROM sessions WHERE id = ?',
      );
      this.listSessionsStmt = this.db.prepare(
        'SELECT * FROM sessions ORDER BY updated_at DESC, id ASC',
      );

      this.upsertApprovalStmt = this.db.prepare(`
      INSERT INTO approvals (
        id,
        session_id,
        cwd,
        tool_name,
        tool_input,
        status,
        reason,
        created_at
      ) VALUES (
        @id,
        @session_id,
        @cwd,
        @tool_name,
        @tool_input,
        @status,
        @reason,
        @created_at
      )
      ON CONFLICT(id) DO UPDATE SET
        session_id = excluded.session_id,
        cwd = excluded.cwd,
        tool_name = excluded.tool_name,
        tool_input = excluded.tool_input,
        status = excluded.status,
        reason = excluded.reason,
        created_at = excluded.created_at
    `);

      this.deleteApprovalByRawIdStmt = this.db.prepare(
        'DELETE FROM approvals WHERE id = ?',
      );

      this.listApprovalsStmt = this.db.prepare(
        'SELECT * FROM approvals ORDER BY created_at DESC, id ASC',
      );

      this.pruneResolvedApprovalsStmt = this.db.prepare(`
      DELETE FROM approvals
      WHERE id IN (
        SELECT id
        FROM approvals
        WHERE status != 'pending'
        ORDER BY created_at DESC, id ASC
        LIMIT -1 OFFSET @limit
      )
      RETURNING id
    `);

      this.insertActivityStmt = this.db.prepare(`
      INSERT INTO activity_log (session_id, event_type, payload, created_at)
      VALUES (@session_id, @event_type, @payload, @created_at)
    `);

      this.pruneSessionActivityStmt = this.db.prepare(`
      DELETE FROM activity_log
      WHERE id IN (
        SELECT id
        FROM activity_log
        WHERE session_id = @session_id
        ORDER BY created_at DESC, id DESC
        LIMIT -1 OFFSET @limit
      )
    `);

      this.pruneGlobalActivityStmt = this.db.prepare(`
      DELETE FROM activity_log
      WHERE id IN (
        SELECT id
        FROM activity_log
        ORDER BY created_at DESC, id DESC
        LIMIT -1 OFFSET @limit
      )
    `);

      this.listActivityStmt = this.db.prepare(`
      SELECT id, session_id, event_type, payload, created_at
      FROM activity_log
      WHERE session_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** Inserts or updates a session record in SQLite. */
  upsertSession(session: SessionState): void {
    const normalized = sessionStateSchema.parse(session);
    this.upsertSessionStmt.run({
      id: normalized.id,
      title: normalized.title,
      cwd: normalized.cwd,
      repo_root: normalized.repoRoot ?? null,
      branch: normalized.branch ?? null,
      is_worktree: normalized.isWorktree ? 1 : 0,
      status: normalized.status,
      current_action: normalized.currentAction,
      context_usage_pct: normalized.contextUsagePct,
      token_count: normalized.tokenCount ?? null,
      dirty_files: JSON.stringify(normalized.dirtyFiles),
      conflict_with_session_ids: JSON.stringify(
        normalized.conflictWithSessionIds,
      ),
      parent_session_id: normalized.parentSessionId ?? null,
      updated_at: normalized.updatedAt,
    });
  }

  /** Retrieves a single validated session by ID, if present and valid. */
  getSession(id: string): SessionState | undefined {
    const parsedId = sessionIdSchema.safeParse(id);
    if (!parsedId.success) {
      return undefined;
    }
    const row = this.getSessionStmt.get(parsedId.data) as
      SessionRow | undefined;
    return row ? mapSessionRow(row) : undefined;
  }

  /** Lists all valid persisted sessions sorted by most recent update. */
  listSessions(): SessionState[] {
    const rows = this.listSessionsStmt.all() as SessionRow[];
    const sessions: SessionState[] = [];
    for (const row of rows) {
      const session = mapSessionRow(row);
      if (session) {
        sessions.push(session);
      }
    }
    return sessions;
  }

  private writeApprovalRow(approval: ApprovalRequest): ApprovalRequest {
    const normalized = approvalRequestSchema.parse(approval);
    this.upsertApprovalStmt.run({
      id: normalized.id,
      session_id: normalized.sessionId,
      cwd: normalized.cwd,
      tool_name: normalized.toolName,
      tool_input: JSON.stringify(normalized.toolInput),
      status: normalized.status,
      reason: normalized.reason ?? null,
      created_at: normalized.createdAt,
    });
    return normalized;
  }

  /**
   * Inserts or updates an approval record in SQLite and prunes resolved
   * approvals beyond the configured retention cap, returning any deleted IDs.
   */
  upsertApproval(approval: ApprovalRequest): string[] {
    const normalized = this.writeApprovalRow(approval);
    return normalized.status === 'pending' ? [] : this.pruneResolvedApprovals();
  }

  /**
   * Deletes resolved approvals beyond the configured retention cap (newest
   * first) while preserving all pending approvals, returning deleted IDs.
   */
  pruneResolvedApprovals(): string[] {
    const rows = this.pruneResolvedApprovalsStmt.all({
      limit: this.maxResolvedApprovals,
    }) as Array<{ id: string }>;
    return rows.map((row) => row.id.trim());
  }

  /** Lists all valid persisted approval requests sorted newest first. */
  listApprovals(): ApprovalRequest[] {
    const rows = this.listApprovalsStmt.all() as ApprovalRow[];
    return collectCanonicalApprovals(rows).approvals;
  }

  /**
   * Deduplicates and normalizes legacy untrimmed approval rows in SQLite,
   * returning the canonical sorted list.
   */
  normalizeLegacyApprovals(): ApprovalRequest[] {
    const rows = this.listApprovalsStmt.all() as ApprovalRow[];
    const collected = collectCanonicalApprovals(rows);
    if (
      collected.rawIdsToDelete.length === 0 &&
      collected.winnersToUpsert.length === 0
    ) {
      return collected.approvals;
    }

    this.runInTransaction(() => {
      for (const rawId of collected.rawIdsToDelete) {
        this.deleteApprovalByRawIdStmt.run(rawId);
      }
      for (const winner of collected.winnersToUpsert) {
        this.writeApprovalRow(winner);
      }
    });

    return collected.approvals;
  }

  /** Appends an audit entry to the activity_log table. */
  appendActivity(
    sessionId: string,
    eventType: string,
    payload: Record<string, unknown>,
    createdAt: number,
  ): void {
    const normalizedSessionId = sessionIdSchema.parse(sessionId);
    this.insertActivityStmt.run({
      session_id: normalizedSessionId,
      event_type: eventType,
      payload: JSON.stringify(payload),
      created_at: createdAt,
    });
    this.pruneSessionActivityStmt.run({
      session_id: normalizedSessionId,
      limit: this.maxActivityPerSession,
    });
    this.pruneGlobalActivityStmt.run({
      limit: this.maxActivityTotal,
    });
  }

  /** Lists recent activity log entries for a session. */
  listActivity(sessionId: string, limit = 50): ActivityLogEntry[] {
    const parsedId = sessionIdSchema.safeParse(sessionId);
    if (!parsedId.success) {
      return [];
    }
    const rows = this.listActivityStmt.all(
      parsedId.data,
      limit,
    ) as ActivityRow[];
    const entries: ActivityLogEntry[] = [];
    for (const row of rows) {
      const parsed = parseJsonSafe(
        row.payload,
        `activity "${String(row.id)}" payload`,
      );
      const payload =
        typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      entries.push({
        id: row.id,
        sessionId: row.session_id,
        eventType: row.event_type,
        payload,
        createdAt: row.created_at,
      });
    }
    return entries;
  }

  /** Executes a synchronous unit of work inside a SQLite transaction. */
  runInTransaction<T>(fn: () => T): T {
    const transaction = this.db.transaction(fn);
    return transaction();
  }

  /** Closes the underlying SQLite database connection. */
  close(): void {
    if (this.db.open) {
      this.db.close();
    }
  }
}
