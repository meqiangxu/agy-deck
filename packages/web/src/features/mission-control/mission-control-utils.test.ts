import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { describe, expect, it } from 'vitest';
import {
  clampContextUsagePct,
  formatToolInput,
  getContextUsageLevel,
  getErrorSessions,
  getPendingApprovals,
  getStatusLane,
  groupSessionsByRepo,
  groupSessionsByStatus,
  isEditableKeyboardTarget,
  resolveConflictPeerTitles,
} from './mission-control-utils.js';

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: 'session-1',
    title: 'Fix auth bug',
    cwd: '/workspace/repo',
    isWorktree: false,
    status: 'running',
    currentAction: 'Running tests',
    contextUsagePct: 40,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 1000,
    ...overrides,
  };
}

function makeApproval(
  overrides: Partial<ApprovalRequest> = {},
): ApprovalRequest {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    sessionId: 'session-1',
    cwd: '/workspace/repo',
    toolName: 'Bash',
    toolInput: { command: 'pnpm test' },
    status: 'pending',
    createdAt: 1000,
    ...overrides,
  };
}

describe('getContextUsageLevel', () => {
  it('evaluates exact threshold boundaries', () => {
    expect(getContextUsageLevel(0)).toBe('normal');
    expect(getContextUsageLevel(75)).toBe('normal');
    expect(getContextUsageLevel(75.1)).toBe('warning');
    expect(getContextUsageLevel(76)).toBe('warning');
    expect(getContextUsageLevel(90)).toBe('warning');
    expect(getContextUsageLevel(90.1)).toBe('critical');
    expect(getContextUsageLevel(91)).toBe('critical');
    expect(getContextUsageLevel(100)).toBe('critical');
    expect(getContextUsageLevel(-5)).toBe('normal');
    expect(getContextUsageLevel(Number.NaN)).toBe('normal');
  });
});

describe('clampContextUsagePct', () => {
  it('clamps out-of-range and non-finite percentages', () => {
    expect(clampContextUsagePct(-10)).toBe(0);
    expect(clampContextUsagePct(125)).toBe(100);
    expect(clampContextUsagePct(75.6)).toBe(76);
    expect(clampContextUsagePct(Number.NaN)).toBe(0);
    expect(clampContextUsagePct(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('getStatusLane', () => {
  it('maps all SessionStatus values to swimlanes', () => {
    expect(getStatusLane('running')).toBe('running');
    expect(getStatusLane('blocked')).toBe('blocked');
    expect(getStatusLane('error')).toBe('blocked');
    expect(getStatusLane('idle')).toBe('idle_done');
    expect(getStatusLane('done')).toBe('idle_done');
    expect(getStatusLane('archived')).toBe('archived');
  });
});

describe('getPendingApprovals', () => {
  it('filters out resolved approvals and sorts pending FIFO', () => {
    const approvals: ApprovalRequest[] = [
      makeApproval({
        id: '00000000-0000-4000-8000-000000000003',
        status: 'pending',
        createdAt: 3000,
      }),
      makeApproval({
        id: '00000000-0000-4000-8000-000000000002',
        status: 'approved',
        createdAt: 1000,
      }),
      makeApproval({
        id: '00000000-0000-4000-8000-000000000004',
        status: 'rejected',
        createdAt: 1500,
      }),
      makeApproval({
        id: '00000000-0000-4000-8000-000000000005',
        status: 'timeout',
        createdAt: 1800,
      }),
      makeApproval({
        id: '00000000-0000-4000-8000-000000000001',
        status: 'pending',
        createdAt: 2000,
      }),
    ];

    const pending = getPendingApprovals(approvals);
    expect(pending.map((item) => item.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000003',
    ]);
  });
});

describe('getErrorSessions', () => {
  it('filters error sessions sorted newest-first', () => {
    const sessions = [
      makeSession({ id: 's1', status: 'running', updatedAt: 5000 }),
      makeSession({ id: 's2', status: 'error', updatedAt: 2000 }),
      makeSession({ id: 's3', status: 'error', updatedAt: 4000 }),
    ];
    expect(getErrorSessions(sessions).map((s) => s.id)).toEqual(['s3', 's2']);
  });
});

describe('groupSessionsByStatus', () => {
  it('groups all 6 statuses and hides archived unless enabled', () => {
    const sessions = [
      makeSession({ id: 's-run', status: 'running', updatedAt: 100 }),
      makeSession({ id: 's-blk', status: 'blocked', updatedAt: 200 }),
      makeSession({ id: 's-err', status: 'error', updatedAt: 300 }),
      makeSession({ id: 's-idl', status: 'idle', updatedAt: 400 }),
      makeSession({ id: 's-don', status: 'done', updatedAt: 500 }),
      makeSession({ id: 's-arc', status: 'archived', updatedAt: 600 }),
    ];

    const hidden = groupSessionsByStatus(sessions, false);
    expect(hidden.map((group) => group.id)).toEqual([
      'running',
      'blocked',
      'idle_done',
    ]);
    expect(hidden[0]?.sessions.map((s) => s.id)).toEqual(['s-run']);
    expect(hidden[1]?.sessions.map((s) => s.id)).toEqual(['s-err', 's-blk']);
    expect(hidden[2]?.sessions.map((s) => s.id)).toEqual(['s-don', 's-idl']);

    const shown = groupSessionsByStatus(sessions, true);
    expect(shown.map((group) => group.id)).toEqual([
      'running',
      'blocked',
      'idle_done',
      'archived',
    ]);
    expect(shown[3]?.sessions.map((s) => s.id)).toEqual(['s-arc']);
  });
});

describe('groupSessionsByRepo', () => {
  it('groups by repoRoot, handles non-git bucket, and respects showArchived', () => {
    const sessions = [
      makeSession({
        id: 's1',
        repoRoot: '/workspace/beta/',
        status: 'idle',
        updatedAt: 100,
      }),
      makeSession({
        id: 's2',
        repoRoot: '/workspace/alpha',
        status: 'running',
        updatedAt: 200,
      }),
      makeSession({
        id: 's3',
        repoRoot: undefined,
        status: 'blocked',
        updatedAt: 300,
      }),
      makeSession({
        id: 's4',
        repoRoot: '/workspace/alpha',
        status: 'archived',
        updatedAt: 400,
      }),
    ];

    const withoutArchived = groupSessionsByRepo(sessions, false);
    expect(withoutArchived.map((g) => g.label)).toEqual([
      'alpha',
      'beta',
      'Other / No Git Repo',
    ]);
    expect(withoutArchived[0]?.sessions.map((s) => s.id)).toEqual(['s2']);

    const withArchived = groupSessionsByRepo(sessions, true);
    expect(withArchived[0]?.sessions.map((s) => s.id)).toEqual(['s2', 's4']);
  });

  it('merges repoRoot paths that differ only by trailing slashes', () => {
    const sessions = [
      makeSession({ id: 's1', repoRoot: '/workspace/alpha', updatedAt: 100 }),
      makeSession({ id: 's2', repoRoot: '/workspace/alpha/', updatedAt: 200 }),
    ];

    const groups = groupSessionsByRepo(sessions, false);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.label).toBe('alpha');
    expect(groups[0]?.sessions.map((s) => s.id)).toEqual(['s2', 's1']);
  });

  it('normalizes Windows separators, duplicate slashes, and dot segments', () => {
    const winSessions = [
      makeSession({ id: 'w1', repoRoot: 'C:\\repo\\app', updatedAt: 100 }),
      makeSession({ id: 'w2', repoRoot: 'C:/repo/app/', updatedAt: 200 }),
    ];
    const winGroups = groupSessionsByRepo(winSessions, false);
    expect(winGroups).toHaveLength(1);
    expect(winGroups[0]?.id).toBe('C:/repo/app');
    expect(winGroups[0]?.label).toBe('app');

    const posixSessions = [
      makeSession({ id: 'p1', repoRoot: '/workspace//app', updatedAt: 100 }),
      makeSession({
        id: 'p2',
        repoRoot: '/workspace/tmp/../app/',
        updatedAt: 200,
      }),
    ];
    const posixGroups = groupSessionsByRepo(posixSessions, false);
    expect(posixGroups).toHaveLength(1);
    expect(posixGroups[0]?.id).toBe('/workspace/app');
    expect(posixGroups[0]?.label).toBe('app');
  });
});

describe('resolveConflictPeerTitles', () => {
  it('deduplicates IDs and falls back to ID when peer is missing', () => {
    const s1 = makeSession({
      id: 's1',
      conflictWithSessionIds: ['s2', 's2', 'missing-id'],
    });
    const s2 = makeSession({ id: 's2', title: 'Refactor store' });
    const map = new Map<string, SessionState>([
      ['s1', s1],
      ['s2', s2],
    ]);

    expect(resolveConflictPeerTitles(s1, map)).toEqual([
      'Refactor store',
      'missing-id',
    ]);
  });
});

describe('formatToolInput', () => {
  it('extracts command without truncation and formats extra fields', () => {
    const longCommand = `echo ${'x'.repeat(300)}`;
    const result = formatToolInput({
      command: longCommand,
      timeoutMs: 5000,
    });

    expect(result.primaryCommand).toBe(longCommand);
    expect(result.formattedJson).toContain('"timeoutMs": 5000');
  });

  it('formats non-shell tool inputs as pretty JSON', () => {
    const result = formatToolInput({ path: 'src/index.ts', line: 10 });
    expect(result.primaryCommand).toBeUndefined();
    expect(result.formattedJson).toContain('"path": "src/index.ts"');
  });

  it('handles circular objects gracefully', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const result = formatToolInput(circular);
    expect(result.formattedJson).toBe('[Unserializable toolInput]');
  });

  it('handles empty toolInput, empty command, and CommandLine fields', () => {
    expect(formatToolInput({})).toEqual({ formattedJson: '{}' });
    expect(formatToolInput({ command: '' })).toEqual({
      formattedJson: '{\n  "command": ""\n}',
    });
    expect(formatToolInput({ CommandLine: 'git status' })).toEqual({
      primaryCommand: 'git status',
    });
    expect(formatToolInput({ command_line: 'ls -la' })).toEqual({
      primaryCommand: 'ls -la',
    });
  });
});

describe('isEditableKeyboardTarget', () => {
  it('returns true for inputs, buttons, ARIA widgets, and dialogs', () => {
    const input = document.createElement('input');
    const button = document.createElement('button');
    const tab = document.createElement('div');
    tab.setAttribute('role', 'tab');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const div = document.createElement('div');
    document.body.append(input, button, tab, editable, div);

    expect(isEditableKeyboardTarget(input)).toBe(true);
    expect(isEditableKeyboardTarget(button)).toBe(true);
    expect(isEditableKeyboardTarget(tab)).toBe(true);
    expect(isEditableKeyboardTarget(editable)).toBe(true);
    expect(isEditableKeyboardTarget(div)).toBe(false);
    expect(isEditableKeyboardTarget(document.body)).toBe(false);
    expect(isEditableKeyboardTarget(null)).toBe(false);
  });
});
