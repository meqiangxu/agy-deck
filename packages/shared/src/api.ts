import { z } from 'zod';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from './config.js';
import {
  type ApprovalDecision,
  type ApprovalRequest,
  type ResolvedApprovalStatus,
  type SessionState,
  type SessionStatus,
  approvalDecisionSchema,
  approvalIdSchema,
  approvalRequestSchema,
  nonEmptyStringSchema,
  resolvedApprovalStatusSchema,
  sessionIdSchema,
  sessionStateSchema,
  sessionStatusSchema,
} from './models.js';

/** Origin of a status heartbeat ingested by the daemon. */
export const HEARTBEAT_SOURCES = ['statusline', 'lifecycle'] as const;
export const heartbeatSourceSchema = z.enum(HEARTBEAT_SOURCES);
export type HeartbeatSource = z.infer<typeof heartbeatSourceSchema>;

/** Payload sent by status-reporter to POST /api/ingest/status. */
export interface IngestStatusRequest {
  id: string;
  cwd: string;
  title?: string;
  repoRoot?: string;
  branch?: string;
  isWorktree?: boolean;
  status?: SessionStatus;
  currentAction?: string;
  contextUsagePct?: number;
  tokenCount?: number;
  dirtyFiles?: string[];
  parentSessionId?: string;
  /**
   * Heartbeat origin controlling idle timeout threshold; defaults to
   * 'statusline'.
   */
  heartbeatSource?: HeartbeatSource;
  /** Client timestamp (Unix ms or seconds); normalized for ordering. */
  updatedAt?: number;
}

export const ingestStatusRequestSchema = z.object({
  id: sessionIdSchema,
  cwd: nonEmptyStringSchema,
  title: z.string().optional(),
  repoRoot: nonEmptyStringSchema.optional(),
  branch: nonEmptyStringSchema.optional(),
  isWorktree: z.boolean().optional(),
  status: sessionStatusSchema.optional(),
  currentAction: z.string().optional(),
  contextUsagePct: z.number().finite().min(0).max(100).optional(),
  tokenCount: z.number().int().nonnegative().optional(),
  dirtyFiles: z.array(nonEmptyStringSchema).optional(),
  parentSessionId: sessionIdSchema.optional(),
  heartbeatSource: heartbeatSourceSchema.optional(),
  updatedAt: z.number().int().nonnegative().optional(),
}) satisfies z.ZodType<IngestStatusRequest>;

/** Response returned by POST /api/ingest/status. */
export interface IngestStatusResponse {
  ok: true;
  session: SessionState;
}

export const ingestStatusResponseSchema = z.object({
  ok: z.literal(true),
  session: sessionStateSchema,
}) satisfies z.ZodType<IngestStatusResponse>;

/** Payload sent by approval-gate to POST /api/approvals/wait. */
export interface ApprovalWaitRequest {
  sessionId: string;
  cwd: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  timeoutMs?: number;
}

export const approvalWaitRequestSchema = z.object({
  sessionId: sessionIdSchema,
  cwd: nonEmptyStringSchema,
  toolName: nonEmptyStringSchema,
  toolInput: z.record(z.string(), z.unknown()),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(DEFAULT_APPROVAL_TIMEOUT_MS)
    .optional(),
}) satisfies z.ZodType<ApprovalWaitRequest>;

/** Response returned by POST /api/approvals/wait once resolved. */
export interface ApprovalWaitResponse {
  approvalId: string;
  status: ResolvedApprovalStatus;
  decision: ApprovalDecision;
  reason?: string;
}

export const approvalWaitResponseSchema = z
  .object({
    approvalId: approvalIdSchema,
    status: resolvedApprovalStatusSchema,
    decision: approvalDecisionSchema,
    reason: z.string().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.status === 'approved' && value.decision !== 'allow') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['decision'],
        message: "Status 'approved' requires decision 'allow'",
      });
    }
    if (value.status === 'rejected' && value.decision !== 'deny') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['decision'],
        message: "Status 'rejected' requires decision 'deny'",
      });
    }
  }) satisfies z.ZodType<ApprovalWaitResponse>;

/** Decisions emitted by the Antigravity PreToolUse hook. */
export const HOOK_DECISIONS = ['allow', 'deny', 'ask'] as const;
export const hookDecisionSchema = z.enum(HOOK_DECISIONS);
export type HookDecision = z.infer<typeof hookDecisionSchema>;

/** JSON written to stdout by the Antigravity PreToolUse hook. */
export interface HookDecisionOutput {
  decision: HookDecision;
  reason?: string;
}

export const hookDecisionOutputSchema = z.object({
  decision: hookDecisionSchema,
  reason: z.string().optional(),
}) satisfies z.ZodType<HookDecisionOutput>;

/** Payload submitted by the dashboard to POST /api/approvals/:id/decide. */
export interface ApprovalDecideRequest {
  decision: ApprovalDecision;
  reason?: string;
}

export const approvalDecideRequestSchema = z.object({
  decision: approvalDecisionSchema,
  reason: z.string().optional(),
}) satisfies z.ZodType<ApprovalDecideRequest>;

/** Response returned by POST /api/approvals/:id/decide. */
export interface ApprovalDecideResponse {
  ok: true;
  approval: ApprovalRequest;
}

export const approvalDecideResponseSchema = z.object({
  ok: z.literal(true),
  approval: approvalRequestSchema,
}) satisfies z.ZodType<ApprovalDecideResponse>;

/** Response returned by GET /api/sessions. */
export interface GetSessionsResponse {
  sessions: SessionState[];
  approvals: ApprovalRequest[];
}

export const getSessionsResponseSchema = z.object({
  sessions: z.array(sessionStateSchema),
  approvals: z.array(approvalRequestSchema),
}) satisfies z.ZodType<GetSessionsResponse>;

/** Untracked file entry included in session diff responses. */
export interface UntrackedFile {
  path: string;
  content?: string;
  truncated?: boolean;
  binary?: boolean;
}

export const untrackedFileSchema = z.object({
  path: nonEmptyStringSchema,
  content: z.string().optional(),
  truncated: z.boolean().optional(),
  binary: z.boolean().optional(),
}) satisfies z.ZodType<UntrackedFile>;

/** Response returned by GET /api/sessions/:id/diff. */
export interface SessionDiffResponse {
  sessionId: string;
  /** Git top-level directory for tracked and untracked paths. */
  worktreeRoot?: string;
  diff: string;
  dirtyFiles: string[];
  untrackedFiles: UntrackedFile[];
}

export const sessionDiffResponseSchema = z.object({
  sessionId: sessionIdSchema,
  worktreeRoot: nonEmptyStringSchema.optional(),
  diff: z.string(),
  dirtyFiles: z.array(nonEmptyStringSchema),
  untrackedFiles: z.array(untrackedFileSchema),
}) satisfies z.ZodType<SessionDiffResponse>;

/** Payload submitted to POST /api/sessions/:id/reply. */
export interface SessionReplyRequest {
  message: string;
}

export const sessionReplyRequestSchema = z.object({
  message: nonEmptyStringSchema,
}) satisfies z.ZodType<SessionReplyRequest>;

/** Response returned by POST /api/sessions/:id/reply. */
export interface SessionReplyResponse {
  ok: true;
  sessionId: string;
  repliedAt: number;
  output?: string;
}

export const sessionReplyResponseSchema = z.object({
  ok: z.literal(true),
  sessionId: sessionIdSchema,
  repliedAt: z.number().int().nonnegative(),
  output: z.string().optional(),
}) satisfies z.ZodType<SessionReplyResponse>;

/** Payload submitted to POST /api/sessions/:id/handoff. */
export interface SessionHandoffRequest {
  targetCwd?: string;
  prompt?: string;
}

export const sessionHandoffRequestSchema = z.object({
  targetCwd: nonEmptyStringSchema.optional(),
  prompt: nonEmptyStringSchema.optional(),
}) satisfies z.ZodType<SessionHandoffRequest>;

/** Response returned by POST /api/sessions/:id/handoff. */
export interface SessionHandoffResponse {
  ok: true;
  parentSessionId: string;
  childSession: SessionState;
  summary: string;
}

export const sessionHandoffResponseSchema = z.object({
  ok: z.literal(true),
  parentSessionId: sessionIdSchema,
  childSession: sessionStateSchema,
  summary: z.string(),
}) satisfies z.ZodType<SessionHandoffResponse>;

/** Response returned by POST /api/sessions/:id/archive. */
export interface SessionArchiveResponse {
  ok: true;
  session: SessionState;
}

export const sessionArchiveResponseSchema = z.object({
  ok: z.literal(true),
  session: sessionStateSchema,
}) satisfies z.ZodType<SessionArchiveResponse>;

/** Payload submitted to POST /api/sessions to start a new session. */
export interface CreateSessionRequest {
  cwd: string;
  prompt: string;
  title?: string;
}

export const createSessionRequestSchema = z.object({
  cwd: nonEmptyStringSchema,
  prompt: nonEmptyStringSchema,
  title: z.string().optional(),
}) satisfies z.ZodType<CreateSessionRequest>;

/** Response returned by POST /api/sessions. */
export interface CreateSessionResponse {
  ok: true;
  session: SessionState;
}

export const createSessionResponseSchema = z.object({
  ok: z.literal(true),
  session: sessionStateSchema,
}) satisfies z.ZodType<CreateSessionResponse>;

/** Response returned by POST /api/debug/mock. */
export interface DebugMockResponse {
  ok: true;
  sessions: SessionState[];
  approvals: ApprovalRequest[];
}

export const debugMockResponseSchema = z.object({
  ok: z.literal(true),
  sessions: z.array(sessionStateSchema),
  approvals: z.array(approvalRequestSchema),
}) satisfies z.ZodType<DebugMockResponse>;

/** Structured error payload returned by daemon HTTP endpoints. */
export interface ApiErrorResponse {
  error: string;
  code?: string;
  details?: unknown;
}

export const apiErrorResponseSchema = z.object({
  error: nonEmptyStringSchema,
  code: nonEmptyStringSchema.optional(),
  details: z.unknown().optional(),
}) satisfies z.ZodType<ApiErrorResponse>;
