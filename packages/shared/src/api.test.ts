import { describe, expect, expectTypeOf, it } from 'vitest';
import { type z } from 'zod';
import {
  HEARTBEAT_SOURCES,
  HOOK_DECISIONS,
  type ApiErrorResponse,
  type ApprovalDecideRequest,
  type ApprovalDecideResponse,
  type ApprovalWaitRequest,
  type ApprovalWaitResponse,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type DebugMockResponse,
  type GetSessionsResponse,
  type HeartbeatSource,
  type HookDecision,
  type HookDecisionOutput,
  type IngestStatusRequest,
  type IngestStatusResponse,
  type SessionArchiveResponse,
  type SessionDiffResponse,
  type SessionHandoffRequest,
  type SessionHandoffResponse,
  type SessionReplyRequest,
  type SessionReplyResponse,
  type UntrackedFile,
  apiErrorResponseSchema,
  approvalDecideRequestSchema,
  approvalDecideResponseSchema,
  approvalWaitRequestSchema,
  approvalWaitResponseSchema,
  createSessionRequestSchema,
  createSessionResponseSchema,
  debugMockResponseSchema,
  getSessionsResponseSchema,
  heartbeatSourceSchema,
  hookDecisionOutputSchema,
  hookDecisionSchema,
  ingestStatusRequestSchema,
  ingestStatusResponseSchema,
  sessionArchiveResponseSchema,
  sessionDiffResponseSchema,
  sessionHandoffRequestSchema,
  sessionHandoffResponseSchema,
  sessionReplyRequestSchema,
  sessionReplyResponseSchema,
  untrackedFileSchema,
} from './api.js';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from './config.js';
import { type ApprovalRequest, type SessionState } from './models.js';

const validUuid = '550e8400-e29b-41d4-a716-446655440000';

const sampleSession: SessionState = {
  id: 'conv-1',
  title: 'Fix auth bug',
  cwd: '/workspace/demo-repo',
  repoRoot: '/workspace/demo-repo',
  branch: 'fix/auth',
  isWorktree: false,
  status: 'running',
  currentAction: 'Running vitest',
  contextUsagePct: 35,
  tokenCount: 9000,
  dirtyFiles: ['src/auth.ts'],
  conflictWithSessionIds: [],
  updatedAt: 1_700_000_000_000,
};

const sampleApproval: ApprovalRequest = {
  id: validUuid,
  sessionId: 'conv-1',
  cwd: '/workspace/demo-repo',
  toolName: 'run_command',
  toolInput: { command: 'rm -rf dist' },
  status: 'approved',
  createdAt: 1_700_000_000_100,
};

describe('ingest status schemas', () => {
  it('accepts minimal and full ingest requests and responses', () => {
    const minimal: IngestStatusRequest = {
      id: 'conv-1',
      cwd: '/workspace/demo-repo',
    };
    expect(ingestStatusRequestSchema.parse(minimal)).toEqual(minimal);

    const full: IngestStatusRequest = {
      id: 'conv-1',
      cwd: '/workspace/demo-repo',
      title: 'Fix auth bug',
      repoRoot: '/workspace/demo-repo',
      branch: 'main',
      isWorktree: true,
      status: 'running',
      currentAction: 'Testing',
      contextUsagePct: 75,
      tokenCount: 1500,
      dirtyFiles: ['a.ts'],
      parentSessionId: 'conv-0',
      heartbeatSource: 'lifecycle',
      updatedAt: 1_700_000_000_000,
    };
    expect(ingestStatusRequestSchema.parse(full)).toEqual(full);
    expect(
      ingestStatusRequestSchema.parse({
        ...minimal,
        heartbeatSource: 'statusline',
      }),
    ).toEqual({
      ...minimal,
      heartbeatSource: 'statusline',
    });
    expect(HEARTBEAT_SOURCES).toEqual(['statusline', 'lifecycle']);
    expect(heartbeatSourceSchema.parse('lifecycle')).toBe('lifecycle');
    expect(heartbeatSourceSchema.parse('statusline')).toBe('statusline');
    expect(heartbeatSourceSchema.safeParse('polling').success).toBe(false);
    expect(
      ingestStatusResponseSchema.parse({ ok: true, session: sampleSession }),
    ).toEqual({ ok: true, session: sampleSession });
  });

  it('rejects invalid heartbeatSource values', () => {
    expect(
      ingestStatusRequestSchema.safeParse({
        id: 'conv-1',
        cwd: '/workspace/repo',
        heartbeatSource: 'polling',
      }).success,
    ).toBe(false);
    expect(
      ingestStatusRequestSchema.safeParse({
        id: 'conv-1',
        cwd: '/workspace/repo',
        heartbeatSource: 123,
      }).success,
    ).toBe(false);
  });

  it('trims id and parentSessionId and rejects whitespace-only values', () => {
    const parsed = ingestStatusRequestSchema.parse({
      id: '  conv-1\t',
      cwd: '/workspace/demo-repo',
      parentSessionId: '\nconv-0 ',
    });
    expect(parsed.id).toBe('conv-1');
    expect(parsed.parentSessionId).toBe('conv-0');
    expect(
      ingestStatusRequestSchema.safeParse({
        id: 'conv-1',
        cwd: '/workspace/repo',
        parentSessionId: '  \t ',
      }).success,
    ).toBe(false);
  });

  it('rejects invalid ingest payloads', () => {
    expect(
      ingestStatusRequestSchema.safeParse({ id: ' ', cwd: '/workspace/repo' })
        .success,
    ).toBe(false);
    expect(
      ingestStatusRequestSchema.safeParse({
        id: 'conv-1',
        cwd: '/workspace/repo',
        contextUsagePct: 101,
      }).success,
    ).toBe(false);
    expect(
      ingestStatusResponseSchema.safeParse({
        ok: false,
        session: sampleSession,
      }).success,
    ).toBe(false);
  });
});

describe('approval wait, hook output, and decide schemas', () => {
  it('validates approvalWaitRequestSchema timeout bounds', () => {
    const validReq: ApprovalWaitRequest = {
      sessionId: 'conv-1',
      cwd: '/workspace/demo-repo',
      toolName: 'run_command',
      toolInput: { cmd: 'pnpm test' },
      timeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
    };
    expect(approvalWaitRequestSchema.parse(validReq)).toEqual(validReq);
    expect(
      approvalWaitRequestSchema.parse({ ...validReq, timeoutMs: 1 }),
    ).toBeDefined();

    for (const badTimeout of [0, -1, 1.5, DEFAULT_APPROVAL_TIMEOUT_MS + 1]) {
      expect(
        approvalWaitRequestSchema.safeParse({
          ...validReq,
          timeoutMs: badTimeout,
        }).success,
      ).toBe(false);
    }
  });

  it('validates approvalWaitResponseSchema and hookDecisionOutputSchema', () => {
    const waitResp: ApprovalWaitResponse = {
      approvalId: validUuid,
      status: 'rejected',
      decision: 'deny',
      reason: 'Run targeted test instead',
    };
    expect(approvalWaitResponseSchema.parse(waitResp)).toEqual(waitResp);
    expect(
      approvalWaitResponseSchema.parse({
        approvalId: validUuid,
        status: 'approved',
        decision: 'allow',
      }),
    ).toEqual({
      approvalId: validUuid,
      status: 'approved',
      decision: 'allow',
    });
    expect(
      approvalWaitResponseSchema.parse({
        approvalId: validUuid,
        status: 'timeout',
        decision: 'allow',
      }),
    ).toBeDefined();
    expect(
      approvalWaitResponseSchema.parse({
        approvalId: validUuid,
        status: 'timeout',
        decision: 'deny',
      }),
    ).toBeDefined();

    expect(
      approvalWaitResponseSchema.safeParse({
        approvalId: validUuid,
        status: 'approved',
        decision: 'deny',
      }).success,
    ).toBe(false);
    expect(
      approvalWaitResponseSchema.safeParse({
        approvalId: validUuid,
        status: 'rejected',
        decision: 'allow',
      }).success,
    ).toBe(false);
    expect(
      approvalWaitResponseSchema.safeParse({ ...waitResp, status: 'pending' })
        .success,
    ).toBe(false);
    expect(
      approvalWaitResponseSchema.safeParse({
        ...waitResp,
        approvalId: 'bad-id',
      }).success,
    ).toBe(false);

    const hookOut: HookDecisionOutput = {
      decision: 'allow',
    };
    expect(hookDecisionOutputSchema.parse(hookOut)).toEqual(hookOut);
    expect(HOOK_DECISIONS).toEqual(['allow', 'deny', 'ask']);
    expect(hookDecisionSchema.parse('ask')).toBe('ask');
    expect(hookDecisionOutputSchema.parse({ decision: 'ask' })).toEqual({
      decision: 'ask',
    });
    expect(
      hookDecisionOutputSchema.parse({
        decision: 'ask',
        reason: 'Daemon offline',
      }),
    ).toEqual({
      decision: 'ask',
      reason: 'Daemon offline',
    });
    expect(
      hookDecisionOutputSchema.safeParse({ decision: 'approve' }).success,
    ).toBe(false);
  });

  it('trims sessionId and approvalId in approval wait schemas', () => {
    const req = approvalWaitRequestSchema.parse({
      sessionId: '  conv-1  ',
      cwd: '/workspace/demo-repo',
      toolName: 'run_command',
      toolInput: {},
    });
    expect(req.sessionId).toBe('conv-1');

    const resp = approvalWaitResponseSchema.parse({
      approvalId: `\t${validUuid}\n`,
      status: 'approved',
      decision: 'allow',
    });
    expect(resp.approvalId).toBe(validUuid);
  });

  it('validates approval decide request and response', () => {
    const req: ApprovalDecideRequest = {
      decision: 'deny',
      reason: 'Missing validation',
    };
    expect(approvalDecideRequestSchema.parse(req)).toEqual(req);
    const decideResp: ApprovalDecideResponse = {
      ok: true,
      approval: sampleApproval,
    };
    expect(approvalDecideResponseSchema.parse(decideResp)).toEqual(decideResp);
  });
});

describe('sessions, diff, reply, handoff, archive, create, mock, error', () => {
  it('validates getSessionsResponseSchema and debugMockResponseSchema', () => {
    const list: GetSessionsResponse = {
      sessions: [sampleSession],
      approvals: [sampleApproval],
    };
    expect(getSessionsResponseSchema.parse(list)).toEqual(list);
    expect(debugMockResponseSchema.parse({ ok: true, ...list })).toEqual({
      ok: true,
      ...list,
    });
  });

  it('validates sessionDiffResponseSchema and untrackedFileSchema', () => {
    const untracked: UntrackedFile = {
      path: 'src/new.ts',
      content: 'export const x = 1;\n',
      truncated: false,
      binary: false,
    };
    expect(untrackedFileSchema.parse(untracked)).toEqual(untracked);
    expect(untrackedFileSchema.safeParse({ path: '  ' }).success).toBe(false);

    const diffResp: SessionDiffResponse = {
      sessionId: 'conv-1',
      diff: 'diff --git a/src/auth.ts b/src/auth.ts',
      dirtyFiles: ['src/auth.ts'],
      untrackedFiles: [untracked],
    };
    expect(sessionDiffResponseSchema.parse(diffResp)).toEqual(diffResp);
  });

  it('validates reply, handoff, archive, and create session schemas', () => {
    expect(sessionReplyRequestSchema.parse({ message: 'Fix tests' })).toEqual({
      message: 'Fix tests',
    });
    expect(
      sessionReplyRequestSchema.safeParse({ message: '   ' }).success,
    ).toBe(false);

    const replyResp: SessionReplyResponse = {
      ok: true,
      sessionId: 'conv-1',
      repliedAt: 1_700_000_001_000,
      output: 'Resumed session',
    };
    expect(sessionReplyResponseSchema.parse(replyResp)).toEqual(replyResp);

    const handoffReq: SessionHandoffRequest = {
      targetCwd: '/workspace/demo-repo-wt',
      prompt: 'Continue PR cleanup',
    };
    expect(sessionHandoffRequestSchema.parse({})).toEqual({});
    expect(sessionHandoffRequestSchema.parse(handoffReq)).toEqual(handoffReq);
    expect(
      sessionHandoffRequestSchema.safeParse({ targetCwd: ' ' }).success,
    ).toBe(false);

    const handoffResp: SessionHandoffResponse = {
      ok: true,
      parentSessionId: 'conv-1',
      childSession: {
        ...sampleSession,
        id: 'conv-2',
        parentSessionId: 'conv-1',
      },
      summary: 'Completed schema implementation.',
    };
    expect(sessionHandoffResponseSchema.parse(handoffResp)).toEqual(
      handoffResp,
    );

    const archiveResp: SessionArchiveResponse = {
      ok: true,
      session: { ...sampleSession, status: 'archived' },
    };
    expect(sessionArchiveResponseSchema.parse(archiveResp)).toEqual(
      archiveResp,
    );

    const createReq: CreateSessionRequest = {
      cwd: '/workspace/demo-repo',
      prompt: 'Add unit tests',
      title: 'Tests',
    };
    expect(createSessionRequestSchema.parse(createReq)).toEqual(createReq);
    expect(
      createSessionRequestSchema.safeParse({ cwd: '/workspace', prompt: '' })
        .success,
    ).toBe(false);
    expect(
      createSessionResponseSchema.parse({ ok: true, session: sampleSession }),
    ).toEqual({ ok: true, session: sampleSession });
  });

  it('validates apiErrorResponseSchema', () => {
    expect(
      sessionDiffResponseSchema.parse({
        sessionId: '  conv-1  ',
        diff: '',
        dirtyFiles: [],
        untrackedFiles: [],
      }).sessionId,
    ).toBe('conv-1');

    expect(
      sessionReplyResponseSchema.parse({
        ok: true,
        sessionId: '\tconv-1\n',
        repliedAt: 1,
      }).sessionId,
    ).toBe('conv-1');

    expect(
      sessionHandoffResponseSchema.parse({
        ok: true,
        parentSessionId: '  conv-1  ',
        childSession: { ...sampleSession, id: '  conv-2  ' },
        summary: 'done',
      }),
    ).toMatchObject({
      parentSessionId: 'conv-1',
      childSession: { id: 'conv-2' },
    });

    const errPayload: ApiErrorResponse = {
      error: 'Session not found',
      code: 'NOT_FOUND',
      details: { sessionId: 'conv-404' },
    };
    expect(apiErrorResponseSchema.parse(errPayload)).toEqual(errPayload);
    expect(apiErrorResponseSchema.safeParse({ error: '  ' }).success).toBe(
      false,
    );
  });
});

describe('API type parity', () => {
  it('matches Zod inferred types to exported API interfaces', () => {
    expectTypeOf<
      z.infer<typeof heartbeatSourceSchema>
    >().toEqualTypeOf<HeartbeatSource>();
    expectTypeOf<
      z.infer<typeof ingestStatusRequestSchema>
    >().toEqualTypeOf<IngestStatusRequest>();
    expectTypeOf<
      z.infer<typeof ingestStatusResponseSchema>
    >().toEqualTypeOf<IngestStatusResponse>();
    expectTypeOf<
      z.infer<typeof approvalWaitRequestSchema>
    >().toEqualTypeOf<ApprovalWaitRequest>();
    expectTypeOf<
      z.infer<typeof approvalWaitResponseSchema>
    >().toEqualTypeOf<ApprovalWaitResponse>();
    expectTypeOf<
      z.infer<typeof hookDecisionSchema>
    >().toEqualTypeOf<HookDecision>();
    expectTypeOf<
      z.infer<typeof hookDecisionOutputSchema>
    >().toEqualTypeOf<HookDecisionOutput>();
    expectTypeOf<
      z.infer<typeof approvalDecideRequestSchema>
    >().toEqualTypeOf<ApprovalDecideRequest>();
    expectTypeOf<
      z.infer<typeof approvalDecideResponseSchema>
    >().toEqualTypeOf<ApprovalDecideResponse>();
    expectTypeOf<
      z.infer<typeof getSessionsResponseSchema>
    >().toEqualTypeOf<GetSessionsResponse>();
    expectTypeOf<
      z.infer<typeof untrackedFileSchema>
    >().toEqualTypeOf<UntrackedFile>();
    expectTypeOf<
      z.infer<typeof sessionDiffResponseSchema>
    >().toEqualTypeOf<SessionDiffResponse>();
    expectTypeOf<
      z.infer<typeof sessionReplyRequestSchema>
    >().toEqualTypeOf<SessionReplyRequest>();
    expectTypeOf<
      z.infer<typeof sessionReplyResponseSchema>
    >().toEqualTypeOf<SessionReplyResponse>();
    expectTypeOf<
      z.infer<typeof sessionHandoffRequestSchema>
    >().toEqualTypeOf<SessionHandoffRequest>();
    expectTypeOf<
      z.infer<typeof sessionHandoffResponseSchema>
    >().toEqualTypeOf<SessionHandoffResponse>();
    expectTypeOf<
      z.infer<typeof sessionArchiveResponseSchema>
    >().toEqualTypeOf<SessionArchiveResponse>();
    expectTypeOf<
      z.infer<typeof createSessionRequestSchema>
    >().toEqualTypeOf<CreateSessionRequest>();
    expectTypeOf<
      z.infer<typeof createSessionResponseSchema>
    >().toEqualTypeOf<CreateSessionResponse>();
    expectTypeOf<
      z.infer<typeof debugMockResponseSchema>
    >().toEqualTypeOf<DebugMockResponse>();
    expectTypeOf<
      z.infer<typeof apiErrorResponseSchema>
    >().toEqualTypeOf<ApiErrorResponse>();
  });
});
