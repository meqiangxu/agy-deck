import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { describe, expect, it } from 'vitest';
import {
  appendSessionActivity,
  buildSessionTimeline,
  createReplyActivityEntry,
  formatToolInputSummary,
} from './activity-feed.js';

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: 's-1',
    title: 'Session 1',
    cwd: '/repo',
    isWorktree: false,
    status: 'running',
    currentAction: 'Running tests',
    contextUsagePct: 40,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 1_000,
    ...overrides,
  };
}

describe('appendSessionActivity', () => {
  it('deduplicates identical consecutive heartbeats and caps history', () => {
    const first = makeSession({ updatedAt: 1_000, currentAction: 'Step A' });
    let log = appendSessionActivity([], undefined, first, 3);
    expect(log).toHaveLength(1);

    // Identical heartbeat with newer timestamp does not duplicate.
    const dup = makeSession({ updatedAt: 2_000, currentAction: 'Step A' });
    log = appendSessionActivity(log, first, dup, 3);
    expect(log).toHaveLength(1);

    const stepB = makeSession({ updatedAt: 3_000, currentAction: 'Step B' });
    log = appendSessionActivity(log, dup, stepB, 3);
    const stepC = makeSession({ updatedAt: 4_000, currentAction: 'Step C' });
    log = appendSessionActivity(log, stepB, stepC, 3);
    const stepD = makeSession({
      updatedAt: 5_000,
      status: 'done',
      currentAction: 'Completed',
    });
    log = appendSessionActivity(log, stepC, stepD, 3);

    expect(log).toHaveLength(3);
    expect(log.map((item) => item.message)).toEqual([
      'Step B',
      'Step C',
      'Completed',
    ]);
  });

  it('preserves array reference on no-op heartbeats', () => {
    const first = makeSession({ updatedAt: 1_000, currentAction: 'Step A' });
    const initialLog = appendSessionActivity([], undefined, first);

    const dupWithPrev = makeSession({
      updatedAt: 2_000,
      currentAction: '  Step A  ',
    });
    expect(appendSessionActivity(initialLog, first, dupWithPrev)).toBe(
      initialLog,
    );

    const dupWithoutPrev = makeSession({
      updatedAt: 3_000,
      currentAction: 'Step A',
    });
    expect(appendSessionActivity(initialLog, undefined, dupWithoutPrev)).toBe(
      initialLog,
    );
  });
});

describe('buildSessionTimeline', () => {
  it('merges status, reply, and approvals newest-first and filters cleanly', () => {
    const s1 = makeSession({ updatedAt: 1_000, currentAction: 'Editing' });
    const activities = [
      ...appendSessionActivity([], undefined, s1),
      createReplyActivityEntry('s-1', 'Please run lint', 3_000),
    ];
    const approvals: ApprovalRequest[] = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        sessionId: 's-1',
        cwd: '/repo',
        toolName: 'run_command',
        toolInput: { command: 'pnpm test' },
        status: 'rejected',
        reason: 'Run unit tests only',
        createdAt: 2_000,
      },
    ];

    const all = buildSessionTimeline(activities, approvals, 'all');
    expect(all.map((item) => item.kind)).toEqual([
      'reply',
      'approval',
      'status',
    ]);

    const onlyStatus = buildSessionTimeline(activities, approvals, 'status');
    expect(onlyStatus.map((item) => item.kind)).toEqual(['reply', 'status']);

    const onlyApprovals = buildSessionTimeline(
      activities,
      approvals,
      'approvals',
    );
    expect(onlyApprovals.map((item) => item.kind)).toEqual(['approval']);
  });
});

describe('formatToolInputSummary', () => {
  it('extracts primary command/path fields or falls back to JSON', () => {
    expect(formatToolInputSummary({ command: 'rm -rf dist' })).toBe(
      'rm -rf dist',
    );
    expect(formatToolInputSummary({ TargetFile: '/repo/src/a.ts' })).toBe(
      '/repo/src/a.ts',
    );
    expect(formatToolInputSummary({ count: 3 })).toContain('"count": 3');
  });
});
