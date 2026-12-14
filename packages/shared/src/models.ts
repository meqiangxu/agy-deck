import { z } from 'zod';
import { hasControlChars } from './config.js';

/** Validates a string that is neither empty nor whitespace-only. */
export const nonEmptyStringSchema = z
  .string()
  .refine((value) => value.trim().length > 0, {
    message: 'String must not be empty or whitespace-only',
  });

/** Trims outer whitespace and validates a non-empty session identifier. */
export const sessionIdSchema = z
  .string()
  .trim()
  .min(1, { message: 'Session ID must not be empty or whitespace-only' })
  .refine((value) => !value.startsWith('-'), {
    message: 'Session ID must not start with "-"',
  })
  .refine((value) => !hasControlChars(value), {
    message: 'Session ID must not contain control characters',
  });

/** Trims outer whitespace and validates a UUID approval identifier. */
export const approvalIdSchema = z
  .string()
  .trim()
  .uuid({ message: 'Approval ID must be a valid UUID' });

export const SESSION_STATUSES = [
  'running',
  'blocked',
  'idle',
  'done',
  'error',
  'archived',
] as const;

export const sessionStatusSchema = z.enum(SESSION_STATUSES);

/** Lifecycle status of an Antigravity session tracked by the daemon. */
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

/** Core session snapshot shared across hooks, daemon, and web UI. */
export interface SessionState {
  id: string;
  title: string;
  cwd: string;
  repoRoot?: string;
  branch?: string;
  isWorktree: boolean;
  status: SessionStatus;
  currentAction: string;
  contextUsagePct: number;
  tokenCount?: number;
  dirtyFiles: string[];
  conflictWithSessionIds: string[];
  parentSessionId?: string;
  /** Daemon receipt timestamp (Unix ms) of the last accepted update. */
  updatedAt: number;
}

export const sessionStateSchema = z.object({
  id: sessionIdSchema,
  title: z.string(),
  cwd: nonEmptyStringSchema,
  repoRoot: nonEmptyStringSchema.optional(),
  branch: nonEmptyStringSchema.optional(),
  isWorktree: z.boolean(),
  status: sessionStatusSchema,
  currentAction: z.string(),
  contextUsagePct: z.number().finite().min(0).max(100),
  tokenCount: z.number().int().nonnegative().optional(),
  dirtyFiles: z.array(nonEmptyStringSchema),
  conflictWithSessionIds: z.array(sessionIdSchema),
  parentSessionId: sessionIdSchema.optional(),
  updatedAt: z.number().int().nonnegative(),
}) satisfies z.ZodType<SessionState>;

export const APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'timeout',
] as const;

export const approvalStatusSchema = z.enum(APPROVAL_STATUSES);

/** Current status of a tool-execution approval request. */
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

export const RESOLVED_APPROVAL_STATUSES = [
  'approved',
  'rejected',
  'timeout',
] as const;

export const resolvedApprovalStatusSchema = z.enum(RESOLVED_APPROVAL_STATUSES);

/** Terminal status values for a resolved approval request. */
export type ResolvedApprovalStatus = z.infer<
  typeof resolvedApprovalStatusSchema
>;

export const APPROVAL_DECISIONS = ['allow', 'deny'] as const;

export const approvalDecisionSchema = z.enum(APPROVAL_DECISIONS);

/** Decision returned to Antigravity PreToolUse hooks. */
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

/** Pending or resolved tool-call approval intercepted by the daemon. */
export interface ApprovalRequest {
  id: string;
  sessionId: string;
  cwd: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  status: ApprovalStatus;
  reason?: string;
  createdAt: number;
}

export const approvalRequestSchema = z.object({
  id: approvalIdSchema,
  sessionId: sessionIdSchema,
  cwd: nonEmptyStringSchema,
  toolName: nonEmptyStringSchema,
  toolInput: z.record(z.string(), z.unknown()),
  status: approvalStatusSchema,
  reason: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
}) satisfies z.ZodType<ApprovalRequest>;
