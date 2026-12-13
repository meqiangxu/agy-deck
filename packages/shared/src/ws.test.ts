import { describe, expect, expectTypeOf, it } from 'vitest';
import { type z } from 'zod';
import { type ApprovalRequest, type SessionState } from './models.js';
import {
  type ApprovalCreatedEvent,
  type ApprovalResolvedEvent,
  type InitStateEvent,
  type InitStatePayload,
  type SessionUpsertEvent,
  WS_EVENT_TYPES,
  type WsEvent,
  type WsEventType,
  approvalCreatedEventSchema,
  approvalResolvedEventSchema,
  initStateEventSchema,
  initStatePayloadSchema,
  sessionUpsertEventSchema,
  wsEventSchema,
} from './ws.js';

const validUuid = '550e8400-e29b-41d4-a716-446655440000';

const sampleSession: SessionState = {
  id: 'conv-1',
  title: 'Monitor build',
  cwd: '/workspace/demo-repo',
  isWorktree: false,
  status: 'running',
  currentAction: 'Building packages',
  contextUsagePct: 20,
  dirtyFiles: [],
  conflictWithSessionIds: [],
  updatedAt: 1_700_000_000_000,
};

const pendingApproval: ApprovalRequest = {
  id: validUuid,
  sessionId: 'conv-1',
  cwd: '/workspace/demo-repo',
  toolName: 'write_file',
  toolInput: { path: 'README.md' },
  status: 'pending',
  createdAt: 1_700_000_000_200,
};

function describeEvent(event: WsEvent): string {
  switch (event.type) {
    case 'INIT_STATE':
      return `init:${String(event.payload.sessions.length)}`;
    case 'SESSION_UPSERT':
      return `session:${event.payload.id}`;
    case 'APPROVAL_CREATED':
      return `created:${event.payload.id}`;
    case 'APPROVAL_RESOLVED':
      return `resolved:${event.payload.status}`;
  }
}

describe('wsEventSchema', () => {
  it('exposes all WS event discriminator types', () => {
    expect(WS_EVENT_TYPES).toEqual([
      'INIT_STATE',
      'SESSION_UPSERT',
      'APPROVAL_CREATED',
      'APPROVAL_RESOLVED',
    ]);
  });

  it('parses all four valid WS event variants and supports narrowing', () => {
    const initEvent: InitStateEvent = {
      type: 'INIT_STATE',
      payload: { sessions: [sampleSession], approvals: [pendingApproval] },
    };
    const sessionEvent: SessionUpsertEvent = {
      type: 'SESSION_UPSERT',
      payload: sampleSession,
    };
    const createdEvent: ApprovalCreatedEvent = {
      type: 'APPROVAL_CREATED',
      payload: pendingApproval,
    };
    const resolvedEvent: ApprovalResolvedEvent = {
      type: 'APPROVAL_RESOLVED',
      payload: { ...pendingApproval, status: 'approved' },
    };

    expect(initStatePayloadSchema.parse(initEvent.payload)).toEqual(
      initEvent.payload,
    );
    expect(initStateEventSchema.parse(initEvent)).toEqual(initEvent);
    expect(sessionUpsertEventSchema.parse(sessionEvent)).toEqual(sessionEvent);
    expect(approvalCreatedEventSchema.parse(createdEvent)).toEqual(
      createdEvent,
    );
    expect(approvalResolvedEventSchema.parse(resolvedEvent)).toEqual(
      resolvedEvent,
    );

    expect(wsEventSchema.parse(initEvent)).toEqual(initEvent);
    expect(wsEventSchema.parse(sessionEvent)).toEqual(sessionEvent);
    expect(wsEventSchema.parse(createdEvent)).toEqual(createdEvent);
    expect(wsEventSchema.parse(resolvedEvent)).toEqual(resolvedEvent);

    expect(describeEvent(wsEventSchema.parse(initEvent))).toBe('init:1');
    expect(describeEvent(wsEventSchema.parse(sessionEvent))).toBe(
      'session:conv-1',
    );
    expect(describeEvent(wsEventSchema.parse(createdEvent))).toBe(
      `created:${validUuid}`,
    );
    expect(describeEvent(wsEventSchema.parse(resolvedEvent))).toBe(
      'resolved:approved',
    );
  });

  it('enforces approval status invariants on created and resolved events', () => {
    for (const status of ['approved', 'rejected', 'timeout'] as const) {
      expect(
        wsEventSchema.safeParse({
          type: 'APPROVAL_CREATED',
          payload: { ...pendingApproval, status },
        }).success,
      ).toBe(false);

      expect(
        wsEventSchema.safeParse({
          type: 'APPROVAL_RESOLVED',
          payload: { ...pendingApproval, status },
        }).success,
      ).toBe(true);
    }

    expect(
      wsEventSchema.safeParse({
        type: 'APPROVAL_RESOLVED',
        payload: pendingApproval,
      }).success,
    ).toBe(false);
  });

  it('rejects unknown event types and mismatched payload shapes', () => {
    expect(
      wsEventSchema.safeParse({ type: 'UNKNOWN_EVENT', payload: {} }).success,
    ).toBe(false);
    expect(
      wsEventSchema.safeParse({
        type: 'SESSION_UPSERT',
        payload: pendingApproval,
      }).success,
    ).toBe(false);
    expect(
      wsEventSchema.safeParse({ type: 'INIT_STATE', payload: sampleSession })
        .success,
    ).toBe(false);
  });
});

describe('WS type parity', () => {
  it('matches Zod inferred types to exported WS interfaces', () => {
    expectTypeOf<WsEventType>().toEqualTypeOf<
      (typeof WS_EVENT_TYPES)[number]
    >();
    expectTypeOf<
      z.infer<typeof initStatePayloadSchema>
    >().toEqualTypeOf<InitStatePayload>();
    expectTypeOf<
      z.infer<typeof initStateEventSchema>
    >().toEqualTypeOf<InitStateEvent>();
    expectTypeOf<
      z.infer<typeof sessionUpsertEventSchema>
    >().toEqualTypeOf<SessionUpsertEvent>();
    expectTypeOf<
      z.infer<typeof approvalCreatedEventSchema>
    >().toEqualTypeOf<ApprovalCreatedEvent>();
    expectTypeOf<
      z.infer<typeof approvalResolvedEventSchema>
    >().toEqualTypeOf<ApprovalResolvedEvent>();
    expectTypeOf<z.infer<typeof wsEventSchema>>().toEqualTypeOf<WsEvent>();
  });
});
