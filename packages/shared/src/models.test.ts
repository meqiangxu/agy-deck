import { describe, expect, expectTypeOf, it } from 'vitest';
import { type z } from 'zod';
import {
  APPROVAL_DECISIONS,
  APPROVAL_STATUSES,
  type ApprovalDecision,
  type ApprovalRequest,
  type ApprovalStatus,
  RESOLVED_APPROVAL_STATUSES,
  type ResolvedApprovalStatus,
  SESSION_STATUSES,
  type SessionState,
  type SessionStatus,
  approvalDecisionSchema,
  approvalIdSchema,
  approvalRequestSchema,
  approvalStatusSchema,
  nonEmptyStringSchema,
  resolvedApprovalStatusSchema,
  sessionIdSchema,
  sessionStateSchema,
  sessionStatusSchema,
} from './models.js';

const validUuid = '550e8400-e29b-41d4-a716-446655440000';

const minimalSession: SessionState = {
  id: 'conv-1',
  title: 'Implement shared models',
  cwd: '/workspace/demo-repo',
  isWorktree: false,
  status: 'running',
  currentAction: 'Editing models.ts',
  contextUsagePct: 42.5,
  dirtyFiles: [],
  conflictWithSessionIds: [],
  updatedAt: 1_700_000_000_000,
};

const fullSession: SessionState = {
  ...minimalSession,
  repoRoot: '/workspace/demo-repo',
  branch: 'feat/shared-models',
  isWorktree: true,
  tokenCount: 12_345,
  dirtyFiles: ['packages/shared/src/models.ts'],
  conflictWithSessionIds: ['conv-2'],
  parentSessionId: 'conv-0',
};

const validApproval: ApprovalRequest = {
  id: validUuid,
  sessionId: 'conv-1',
  cwd: '/workspace/demo-repo',
  toolName: 'run_command',
  toolInput: { command: 'pnpm test', cwd: '/workspace/demo-repo' },
  status: 'pending',
  createdAt: 1_700_000_000_100,
};

describe('nonEmptyStringSchema', () => {
  it('accepts non-empty strings and rejects empty or whitespace-only', () => {
    expect(nonEmptyStringSchema.parse('abc')).toBe('abc');
    expect(nonEmptyStringSchema.parse('  abc  ')).toBe('  abc  ');
    expect(nonEmptyStringSchema.safeParse('').success).toBe(false);
    expect(nonEmptyStringSchema.safeParse('   \t\n ').success).toBe(false);
  });
});

describe('sessionIdSchema and approvalIdSchema', () => {
  it('trims outer whitespace on sessionIdSchema and preserves inner chars', () => {
    expect(sessionIdSchema.parse('  sess-1  ')).toBe('sess-1');
    expect(sessionIdSchema.parse('\tsess 1\n')).toBe('sess 1');
    expect(sessionIdSchema.safeParse('').success).toBe(false);
    expect(sessionIdSchema.safeParse('  \t\n ').success).toBe(false);
  });

  it('rejects leading "-" and ASCII control chars on sessionIdSchema', () => {
    for (const invalid of [
      '-flag',
      '--help',
      '  -x  ',
      'sess\u0000id',
      'sess\nid',
      'sess\tid',
      'sess\x7fid',
    ]) {
      expect(sessionIdSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('trims outer whitespace on approvalIdSchema and validates UUIDs', () => {
    expect(approvalIdSchema.parse(`  ${validUuid}\t\n`)).toBe(validUuid);
    expect(approvalIdSchema.safeParse('not-a-uuid').success).toBe(false);
    expect(approvalIdSchema.safeParse('   ').success).toBe(false);
  });
});

describe('enum schemas', () => {
  it('validates session statuses', () => {
    for (const status of SESSION_STATUSES) {
      expect(sessionStatusSchema.parse(status)).toBe(status);
    }
    expect(sessionStatusSchema.safeParse('unknown').success).toBe(false);
  });

  it('validates approval statuses and decisions', () => {
    for (const status of APPROVAL_STATUSES) {
      expect(approvalStatusSchema.parse(status)).toBe(status);
    }
    for (const status of RESOLVED_APPROVAL_STATUSES) {
      expect(resolvedApprovalStatusSchema.parse(status)).toBe(status);
    }
    expect(resolvedApprovalStatusSchema.safeParse('pending').success).toBe(
      false,
    );

    for (const decision of APPROVAL_DECISIONS) {
      expect(approvalDecisionSchema.parse(decision)).toBe(decision);
    }
    expect(approvalDecisionSchema.safeParse('reject').success).toBe(false);
  });
});

describe('sessionStateSchema', () => {
  it('parses minimal and full session payloads', () => {
    expect(sessionStateSchema.parse(minimalSession)).toEqual(minimalSession);
    expect(sessionStateSchema.parse(fullSession)).toEqual(fullSession);
  });

  it('accepts boundary values for numbers and empty optional strings', () => {
    const boundarySession = {
      ...minimalSession,
      title: '',
      currentAction: '',
      contextUsagePct: 0,
      tokenCount: 0,
      updatedAt: 0,
    };
    expect(sessionStateSchema.parse(boundarySession)).toEqual(boundarySession);
    expect(
      sessionStateSchema.parse({ ...minimalSession, contextUsagePct: 100 }),
    ).toBeDefined();
  });

  it('trims session identifiers while preserving non-ID strings', () => {
    const parsed = sessionStateSchema.parse({
      ...fullSession,
      id: '  conv-1\t',
      cwd: '  /workspace/demo-repo  ',
      parentSessionId: '\nconv-0 ',
      conflictWithSessionIds: ['  conv-2  ', '\tconv-3\n'],
    });
    expect(parsed.id).toBe('conv-1');
    expect(parsed.cwd).toBe('  /workspace/demo-repo  ');
    expect(parsed.parentSessionId).toBe('conv-0');
    expect(parsed.conflictWithSessionIds).toEqual(['conv-2', 'conv-3']);
  });

  it('rejects whitespace-only identifiers, paths, and dirty files', () => {
    expect(
      sessionStateSchema.safeParse({ ...minimalSession, id: '   ' }).success,
    ).toBe(false);
    expect(
      sessionStateSchema.safeParse({ ...minimalSession, cwd: '' }).success,
    ).toBe(false);
    expect(
      sessionStateSchema.safeParse({ ...minimalSession, repoRoot: ' ' })
        .success,
    ).toBe(false);
    expect(
      sessionStateSchema.safeParse({ ...minimalSession, branch: '\t' }).success,
    ).toBe(false);
    expect(
      sessionStateSchema.safeParse({ ...minimalSession, parentSessionId: ' ' })
        .success,
    ).toBe(false);
    expect(
      sessionStateSchema.safeParse({ ...minimalSession, dirtyFiles: ['  '] })
        .success,
    ).toBe(false);
    expect(
      sessionStateSchema.safeParse({
        ...minimalSession,
        conflictWithSessionIds: [''],
      }).success,
    ).toBe(false);
  });

  it('rejects invalid numeric ranges and types', () => {
    for (const badPct of [-0.1, 100.1, Number.NaN, Infinity, -Infinity]) {
      expect(
        sessionStateSchema.safeParse({
          ...minimalSession,
          contextUsagePct: badPct,
        }).success,
      ).toBe(false);
    }

    for (const badInt of [-1, 1.5, Number.NaN]) {
      expect(
        sessionStateSchema.safeParse({
          ...minimalSession,
          tokenCount: badInt,
        }).success,
      ).toBe(false);
      expect(
        sessionStateSchema.safeParse({
          ...minimalSession,
          updatedAt: badInt,
        }).success,
      ).toBe(false);
    }
  });
});

describe('approvalRequestSchema', () => {
  it('parses valid pending and resolved approval requests', () => {
    expect(approvalRequestSchema.parse(validApproval)).toEqual(validApproval);

    const rejected: ApprovalRequest = {
      ...validApproval,
      status: 'rejected',
      reason: 'Use --frozen-lockfile instead',
    };
    expect(approvalRequestSchema.parse(rejected)).toEqual(rejected);
  });

  it('trims id and sessionId on approval requests', () => {
    const parsed = approvalRequestSchema.parse({
      ...validApproval,
      id: `  ${validUuid}  `,
      sessionId: '\tconv-1\n',
    });
    expect(parsed.id).toBe(validUuid);
    expect(parsed.sessionId).toBe('conv-1');
  });

  it('rejects invalid UUID, whitespace strings, and non-record toolInput', () => {
    expect(
      approvalRequestSchema.safeParse({ ...validApproval, id: 'not-a-uuid' })
        .success,
    ).toBe(false);
    expect(
      approvalRequestSchema.safeParse({ ...validApproval, sessionId: ' ' })
        .success,
    ).toBe(false);
    expect(
      approvalRequestSchema.safeParse({ ...validApproval, cwd: '' }).success,
    ).toBe(false);
    expect(
      approvalRequestSchema.safeParse({ ...validApproval, toolName: '  ' })
        .success,
    ).toBe(false);
    expect(
      approvalRequestSchema.safeParse({ ...validApproval, createdAt: -10 })
        .success,
    ).toBe(false);

    for (const badInput of [null, ['cmd'], 'ls', 123]) {
      expect(
        approvalRequestSchema.safeParse({
          ...validApproval,
          toolInput: badInput,
        }).success,
      ).toBe(false);
    }
  });
});

describe('model type parity', () => {
  it('matches Zod inferred types to exported TypeScript interfaces', () => {
    expectTypeOf<
      z.infer<typeof sessionStatusSchema>
    >().toEqualTypeOf<SessionStatus>();
    expectTypeOf<
      z.infer<typeof sessionStateSchema>
    >().toEqualTypeOf<SessionState>();
    expectTypeOf<
      z.infer<typeof approvalStatusSchema>
    >().toEqualTypeOf<ApprovalStatus>();
    expectTypeOf<
      z.infer<typeof resolvedApprovalStatusSchema>
    >().toEqualTypeOf<ResolvedApprovalStatus>();
    expectTypeOf<
      z.infer<typeof approvalDecisionSchema>
    >().toEqualTypeOf<ApprovalDecision>();
    expectTypeOf<
      z.infer<typeof approvalRequestSchema>
    >().toEqualTypeOf<ApprovalRequest>();
  });
});
