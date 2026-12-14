import { z } from 'zod';
import { getSessionsResponseSchema } from './api.js';
import {
  type ApprovalRequest,
  type SessionState,
  approvalRequestSchema,
  sessionStateSchema,
} from './models.js';

export const WS_EVENT_TYPES = [
  'INIT_STATE',
  'SESSION_UPSERT',
  'APPROVAL_CREATED',
  'APPROVAL_RESOLVED',
] as const;

/** Discriminator values for daemon-to-dashboard WebSocket messages. */
export type WsEventType = (typeof WS_EVENT_TYPES)[number];

/** Initial state snapshot delivered when a dashboard client connects. */
export interface InitStatePayload {
  sessions: SessionState[];
  approvals: ApprovalRequest[];
}

export const initStatePayloadSchema =
  getSessionsResponseSchema satisfies z.ZodType<InitStatePayload>;

/** WebSocket event carrying the full initial dashboard state. */
export interface InitStateEvent {
  type: 'INIT_STATE';
  payload: InitStatePayload;
}

export const initStateEventSchema = z.object({
  type: z.literal('INIT_STATE'),
  payload: initStatePayloadSchema,
}) satisfies z.ZodType<InitStateEvent>;

/** WebSocket event emitted when a session is created or updated. */
export interface SessionUpsertEvent {
  type: 'SESSION_UPSERT';
  payload: SessionState;
}

export const sessionUpsertEventSchema = z.object({
  type: z.literal('SESSION_UPSERT'),
  payload: sessionStateSchema,
}) satisfies z.ZodType<SessionUpsertEvent>;

/** WebSocket event emitted when a pending approval request is created. */
export interface ApprovalCreatedEvent {
  type: 'APPROVAL_CREATED';
  payload: ApprovalRequest;
}

export const approvalCreatedEventSchema = z.object({
  type: z.literal('APPROVAL_CREATED'),
  payload: approvalRequestSchema.refine(
    (approval) => approval.status === 'pending',
    {
      message: "APPROVAL_CREATED payload must have status 'pending'",
    },
  ),
}) satisfies z.ZodType<ApprovalCreatedEvent>;

/** WebSocket event emitted when an approval request leaves pending state. */
export interface ApprovalResolvedEvent {
  type: 'APPROVAL_RESOLVED';
  payload: ApprovalRequest;
}

export const approvalResolvedEventSchema = z.object({
  type: z.literal('APPROVAL_RESOLVED'),
  payload: approvalRequestSchema.refine(
    (approval) => approval.status !== 'pending',
    {
      message: "APPROVAL_RESOLVED payload must not have status 'pending'",
    },
  ),
}) satisfies z.ZodType<ApprovalResolvedEvent>;

/** Discriminated union of all WebSocket events emitted by the daemon. */
export type WsEvent =
  | InitStateEvent
  | SessionUpsertEvent
  | ApprovalCreatedEvent
  | ApprovalResolvedEvent;

export const wsEventSchema = z.discriminatedUnion('type', [
  initStateEventSchema,
  sessionUpsertEventSchema,
  approvalCreatedEventSchema,
  approvalResolvedEventSchema,
]) satisfies z.ZodType<WsEvent>;
