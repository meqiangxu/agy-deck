import { randomUUID } from 'node:crypto';
import {
  type ApprovalDecideRequest,
  type ApprovalRequest,
  type ApprovalWaitRequest,
  type ApprovalWaitResponse,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  type ResolvedApprovalStatus,
  approvalDecideRequestSchema,
  approvalIdSchema,
  approvalWaitRequestSchema,
  sessionIdSchema,
} from '@agy-deck/shared';
import { type DaemonStore } from './store.js';

const TIMEOUT_REASON = 'Approval timed out';
const DISCONNECT_REASON = 'Client disconnected';
const SHUTDOWN_REASON = 'Daemon shutting down';
const SESSION_ARCHIVED_REASON = 'Session archived';

/** Error thrown when an approval wait is attempted after queue shutdown. */
export class ApprovalQueueClosedError extends Error {
  constructor(message = 'Approval queue is shutting down') {
    super(message);
    this.name = 'ApprovalQueueClosedError';
  }
}

/** Error thrown when a wait is already aborted before registration. */
export class ApprovalAbortedError extends Error {
  constructor(message = 'Approval wait was aborted') {
    super(message);
    this.name = 'ApprovalAbortedError';
  }
}

/** Options for constructing an ApprovalQueue instance. */
export interface ApprovalQueueOptions {
  store: DaemonStore;
  defaultTimeoutMs?: number;
  generateId?: () => string;
}

/** Result returned when deciding an approval via ApprovalQueue. */
export type DecideApprovalResult =
  | { ok: true; approval: ApprovalRequest }
  | { ok: false; reason: 'not_found' | 'already_resolved' };

interface PendingResolverEntry {
  readonly approvalId: string;
  readonly sessionId: string;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly abortSignal?: AbortSignal;
  readonly onAbort?: () => void;
  readonly resolve: (response: ApprovalWaitResponse) => void;
  settled: boolean;
}

function validateDefaultTimeoutMs(value: number): number {
  if (
    !Number.isInteger(value) ||
    value < 1 ||
    value > DEFAULT_APPROVAL_TIMEOUT_MS
  ) {
    throw new RangeError(`Invalid defaultTimeoutMs: ${String(value)}`);
  }
  return value;
}

function cleanupEntryResources(entry: PendingResolverEntry): void {
  clearTimeout(entry.timer);
  if (entry.abortSignal && entry.onAbort) {
    entry.abortSignal.removeEventListener('abort', entry.onAbort);
  }
}

/**
 * Coordinates blocking /api/approvals/wait requests, deferred Promise
 * resolution on /api/approvals/:id/decide, timeouts, disconnects, and
 * clean shutdown.
 */
export class ApprovalQueue {
  private readonly store: DaemonStore;
  private readonly defaultTimeoutMs: number;
  private readonly generateId: () => string;
  private readonly pendingResolvers = new Map<string, PendingResolverEntry>();
  private closed = false;

  constructor(options: ApprovalQueueOptions) {
    this.store = options.store;
    this.defaultTimeoutMs = validateDefaultTimeoutMs(
      options.defaultTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    );
    this.generateId = options.generateId ?? (() => randomUUID());
  }

  /** Returns the number of currently suspended approval wait requests. */
  getPendingCount(): number {
    return this.pendingResolvers.size;
  }

  /** Returns true if an active waiter exists for the given approval ID. */
  hasPending(approvalId: string): boolean {
    const parsedId = approvalIdSchema.safeParse(approvalId);
    if (!parsedId.success) {
      return false;
    }
    return this.pendingResolvers.has(parsedId.data);
  }

  /**
   * Registers a pending approval in the store and suspends until decided,
   * timed out, aborted by client disconnect, or shut down.
   */
  waitForApproval(
    input: ApprovalWaitRequest,
    signal?: AbortSignal,
  ): Promise<ApprovalWaitResponse> {
    if (this.closed) {
      return Promise.reject(new ApprovalQueueClosedError());
    }
    if (signal?.aborted) {
      return Promise.reject(new ApprovalAbortedError());
    }

    return new Promise<ApprovalWaitResponse>((resolve) => {
      const normalized = approvalWaitRequestSchema.parse(input);
      const approvalId = approvalIdSchema.parse(this.generateId());
      if (this.pendingResolvers.has(approvalId)) {
        throw new Error(`Approval "${approvalId}" already exists`);
      }

      const timeoutMs = normalized.timeoutMs ?? this.defaultTimeoutMs;
      const timer = setTimeout(() => {
        this.settleAsTimeout(approvalId, TIMEOUT_REASON);
      }, timeoutMs);
      timer.unref();

      const onAbort = signal
        ? (): void => {
            this.settleAsTimeout(approvalId, DISCONNECT_REASON);
          }
        : undefined;

      const entry: PendingResolverEntry = {
        approvalId,
        sessionId: normalized.sessionId,
        timer,
        ...(signal !== undefined ? { abortSignal: signal } : {}),
        ...(onAbort !== undefined ? { onAbort } : {}),
        resolve,
        settled: false,
      };

      this.pendingResolvers.set(approvalId, entry);

      if (signal && onAbort) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        this.store.createPendingApproval({
          id: approvalId,
          sessionId: normalized.sessionId,
          cwd: normalized.cwd,
          toolName: normalized.toolName,
          toolInput: normalized.toolInput,
        });
      } catch (error) {
        if (!entry.settled) {
          entry.settled = true;
          if (this.pendingResolvers.get(approvalId) === entry) {
            this.pendingResolvers.delete(approvalId);
          }
          cleanupEntryResources(entry);
        }
        throw error;
      }

      if (!entry.settled && signal?.aborted) {
        this.settleAsTimeout(approvalId, DISCONNECT_REASON);
      }
    });
  }

  /**
   * Applies an allow/deny decision to an approval in the store and wakes any
   * suspended waiter immediately.
   */
  decide(
    approvalId: string,
    input: ApprovalDecideRequest,
  ): DecideApprovalResult {
    const normalizedId = approvalIdSchema.parse(approvalId);
    const normalizedInput = approvalDecideRequestSchema.parse(input);
    const status: ResolvedApprovalStatus =
      normalizedInput.decision === 'allow' ? 'approved' : 'rejected';

    const result = this.store.resolveApproval(normalizedId, {
      status,
      ...(normalizedInput.reason !== undefined
        ? { reason: normalizedInput.reason }
        : {}),
    });
    if (!result.ok) {
      return result;
    }

    const entry = this.pendingResolvers.get(normalizedId);
    if (entry && !entry.settled) {
      entry.settled = true;
      this.pendingResolvers.delete(normalizedId);
      cleanupEntryResources(entry);

      const response: ApprovalWaitResponse = {
        approvalId: result.approval.id,
        status,
        decision: normalizedInput.decision,
      };
      if (result.approval.reason !== undefined) {
        response.reason = result.approval.reason;
      }
      entry.resolve(response);
    }

    return { ok: true, approval: result.approval };
  }

  /**
   * Expires any pending approvals in the store that do not have an active
   * in-memory waiter (for example, after an ungraceful daemon restart).
   */
  expireOrphanedApprovals(reason = 'Daemon restarted'): number {
    let expiredCount = 0;
    for (const approval of this.store.getPendingApprovals()) {
      if (!this.pendingResolvers.has(approval.id)) {
        const result = this.store.resolveApproval(approval.id, {
          status: 'timeout',
          reason,
        });
        if (result.ok) {
          expiredCount += 1;
        }
      }
    }
    return expiredCount;
  }

  /**
   * Rejects all pending approvals (both active waiters and store-only entries)
   * belonging to an archived or cancelled session.
   */
  cancelSessionApprovals(
    sessionId: string,
    reason = SESSION_ARCHIVED_REASON,
  ): number {
    const parsedId = sessionIdSchema.safeParse(sessionId);
    if (!parsedId.success) {
      return 0;
    }

    const targetSessionId = parsedId.data;
    let settledCount = 0;

    const matchingIds: string[] = [];
    for (const [approvalId, entry] of this.pendingResolvers.entries()) {
      if (entry.sessionId === targetSessionId) {
        matchingIds.push(approvalId);
      }
    }

    const settledWaiterIds = new Set<string>();
    for (const approvalId of matchingIds) {
      if (this.settlePendingEntry(approvalId, 'rejected', reason)) {
        settledWaiterIds.add(approvalId);
        settledCount += 1;
      }
    }

    for (const approval of this.store.getPendingApprovals(targetSessionId)) {
      try {
        const result = this.store.resolveApproval(approval.id, {
          status: 'rejected',
          reason,
        });
        if (result.ok && !settledWaiterIds.has(approval.id)) {
          settledCount += 1;
        }
      } catch (error) {
        console.error(
          `[daemon] Failed to cancel approval "${approval.id}":`,
          error,
        );
      }
    }

    return settledCount;
  }

  /**
   * Closes the queue and resolves all in-flight approval waiters with a
   * fail-closed timeout response.
   */
  shutdown(): number {
    if (this.closed) {
      return 0;
    }
    this.closed = true;

    const pendingIds = [...this.pendingResolvers.keys()];
    for (const approvalId of pendingIds) {
      this.settleAsTimeout(approvalId, SHUTDOWN_REASON);
    }
    return pendingIds.length;
  }

  private settleAsTimeout(approvalId: string, reason: string): void {
    this.settlePendingEntry(approvalId, 'timeout', reason);
  }

  private settlePendingEntry(
    approvalId: string,
    status: 'timeout' | 'rejected',
    reason: string,
  ): boolean {
    const entry = this.pendingResolvers.get(approvalId);
    if (!entry || entry.settled) {
      return false;
    }

    entry.settled = true;
    this.pendingResolvers.delete(approvalId);
    cleanupEntryResources(entry);

    try {
      this.store.resolveApproval(approvalId, {
        status,
        reason,
      });
    } catch (error) {
      console.error(
        `[daemon] Failed to persist ${status} for approval "${approvalId}":`,
        error,
      );
    } finally {
      entry.resolve({
        approvalId,
        status,
        decision: 'deny',
        reason,
      });
    }

    return true;
  }
}
