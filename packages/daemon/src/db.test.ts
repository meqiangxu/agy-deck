import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { DaemonDatabase } from './db.js';

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-db-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'daemon.db');
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('DaemonDatabase', () => {
  it('persists sessions, parentSessionId lineage, approvals, and activity', () => {
    const dbPath = createTempDbPath();
    const db = new DaemonDatabase(dbPath);

    const parent: SessionState = {
      id: 'parent-1',
      title: 'Parent Session',
      cwd: '/workspace/acme-api',
      repoRoot: '/workspace/acme-api',
      branch: 'main',
      isWorktree: false,
      status: 'running',
      currentAction: 'Editing routes',
      contextUsagePct: 40,
      dirtyFiles: ['src/index.ts'],
      conflictWithSessionIds: [],
      updatedAt: 1_000,
    };

    const child: SessionState = {
      id: 'child-1',
      title: 'Child Session',
      cwd: '/workspace/acme-api-wt',
      repoRoot: '/workspace/acme-api',
      branch: 'feat/child',
      isWorktree: true,
      status: 'idle',
      currentAction: 'Waiting',
      contextUsagePct: 12,
      dirtyFiles: [],
      conflictWithSessionIds: [],
      parentSessionId: 'parent-1',
      updatedAt: 2_000,
    };

    const approval: ApprovalRequest = {
      id: '22222222-2222-4222-8222-222222222222',
      sessionId: 'parent-1',
      cwd: '/workspace/acme-api',
      toolName: 'run_command',
      toolInput: { command: 'pnpm test' },
      status: 'pending',
      createdAt: 2_500,
    };

    db.runInTransaction(() => {
      db.upsertSession(parent);
      db.upsertSession(child);
      db.upsertApproval(approval);
      db.appendActivity(
        'parent-1',
        'SESSION_INGEST',
        { status: 'running' },
        1_000,
      );
    });

    db.close();

    const reopened = new DaemonDatabase(dbPath);
    expect(reopened.getSession('child-1')).toEqual(child);
    expect(reopened.listSessions()).toEqual([child, parent]);
    expect(reopened.listApprovals()).toEqual([approval]);
    expect(reopened.listActivity('parent-1')).toHaveLength(1);
    expect(reopened.listActivity('parent-1')[0]?.eventType).toBe(
      'SESSION_INGEST',
    );
    reopened.close();
  });

  it('rolls back failed transactions and skips corrupted rows safely', () => {
    const dbPath = createTempDbPath();
    const db = new DaemonDatabase(dbPath);
    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    expect(() =>
      db.runInTransaction(() => {
        db.upsertSession({
          id: 'rolled-back',
          title: 'Rollback',
          cwd: '/workspace/repo',
          isWorktree: false,
          status: 'running',
          currentAction: '',
          contextUsagePct: 0,
          dirtyFiles: [],
          conflictWithSessionIds: [],
          updatedAt: 100,
        });
        throw new Error('boom');
      }),
    ).toThrow('boom');

    expect(db.getSession('rolled-back')).toBeUndefined();
    db.close();

    const rawDb = new Database(dbPath);
    rawDb
      .prepare(
        `INSERT INTO sessions (
          id, title, cwd, is_worktree, status, current_action,
          context_usage_pct, dirty_files, conflict_with_session_ids, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'corrupt-session',
        'Corrupt',
        '/workspace/bad',
        0,
        'running',
        '',
        0,
        '{broken-json',
        '[]',
        500,
      );
    rawDb.close();

    const reopened = new DaemonDatabase(dbPath);
    expect(reopened.listSessions()).toEqual([]);
    expect(warnSpy).toHaveBeenCalled();
    reopened.close();
  });

  it('enforces per-session retention cap with tie-breaking and isolates sessions', () => {
    const db = new DaemonDatabase(':memory:', {
      maxActivityPerSession: 3,
      maxActivityTotal: 100,
    });

    db.appendActivity('s1', 'EVT', { seq: 1 }, 1_000);
    db.appendActivity('s1', 'EVT', { seq: 2 }, 1_000);
    db.appendActivity('s1', 'EVT', { seq: 3 }, 1_000);
    db.appendActivity('s1', 'EVT', { seq: 4 }, 1_000);
    db.appendActivity('s2', 'EVT', { seq: 1 }, 900);

    const s1Entries = db.listActivity('s1', 10);
    expect(s1Entries).toHaveLength(3);
    expect(s1Entries.map((entry) => entry.payload.seq)).toEqual([4, 3, 2]);

    const s2Entries = db.listActivity('s2', 10);
    expect(s2Entries).toHaveLength(1);
    expect(s2Entries[0]?.payload.seq).toBe(1);

    db.close();
  });

  it('enforces global retention cap across multiple sessions', () => {
    const db = new DaemonDatabase(':memory:', {
      maxActivityPerSession: 10,
      maxActivityTotal: 4,
    });

    db.appendActivity('s1', 'EVT', { label: 'a' }, 100);
    db.appendActivity('s2', 'EVT', { label: 'b' }, 200);
    db.appendActivity('s1', 'EVT', { label: 'c' }, 300);
    db.appendActivity('s3', 'EVT', { label: 'd' }, 400);
    db.appendActivity('s2', 'EVT', { label: 'e' }, 500);

    expect(db.listActivity('s1', 10).map((e) => e.payload.label)).toEqual([
      'c',
    ]);
    expect(db.listActivity('s2', 10).map((e) => e.payload.label)).toEqual([
      'e',
      'b',
    ]);
    expect(db.listActivity('s3', 10).map((e) => e.payload.label)).toEqual([
      'd',
    ]);

    db.close();
  });

  it('reverts both activity insert and pruning on transaction rollback', () => {
    const db = new DaemonDatabase(':memory:', {
      maxActivityPerSession: 2,
      maxActivityTotal: 10,
    });

    db.appendActivity('s1', 'EVT', { seq: 1 }, 100);
    db.appendActivity('s1', 'EVT', { seq: 2 }, 200);

    expect(() =>
      db.runInTransaction(() => {
        db.appendActivity('s1', 'EVT', { seq: 3 }, 300);
        throw new Error('rollback');
      }),
    ).toThrow('rollback');

    const entries = db.listActivity('s1', 10);
    expect(entries.map((entry) => entry.payload.seq)).toEqual([2, 1]);

    db.close();
  });

  it('rejects invalid retention options with RangeError', () => {
    expect(
      () => new DaemonDatabase(':memory:', { maxActivityPerSession: 0 }),
    ).toThrow(RangeError);
    expect(
      () => new DaemonDatabase(':memory:', { maxActivityPerSession: -5 }),
    ).toThrow(RangeError);
    expect(
      () => new DaemonDatabase(':memory:', { maxActivityTotal: 1.5 }),
    ).toThrow(RangeError);
  });

  it('normalizes padded IDs on writes/queries and trims legacy raw rows', () => {
    const dbPath = createTempDbPath();
    const db = new DaemonDatabase(dbPath);
    const uuid = '33333333-3333-4333-8333-333333333333';

    db.upsertSession({
      id: '  sess-pad  ',
      title: 'Padded',
      cwd: '/workspace/repo',
      isWorktree: false,
      status: 'running',
      currentAction: '',
      contextUsagePct: 0,
      dirtyFiles: [],
      conflictWithSessionIds: ['  peer-1  '],
      parentSessionId: '\tparent-pad\n',
      updatedAt: 1_000,
    });
    db.upsertApproval({
      id: `  ${uuid}  `,
      sessionId: '  sess-pad  ',
      cwd: '/workspace/repo',
      toolName: 'run_command',
      toolInput: {},
      status: 'pending',
      createdAt: 1_500,
    });
    db.appendActivity('  sess-pad  ', 'TEST_EVENT', { ok: true }, 1_200);

    expect(db.getSession('\tsess-pad\n')?.id).toBe('sess-pad');
    expect(db.getSession('  sess-pad  ')?.parentSessionId).toBe('parent-pad');
    expect(db.getSession('  sess-pad  ')?.conflictWithSessionIds).toEqual([
      'peer-1',
    ]);
    expect(db.getSession('   ')).toBeUndefined();
    expect(db.listApprovals()[0]).toMatchObject({
      id: uuid,
      sessionId: 'sess-pad',
    });
    expect(db.listActivity('  sess-pad  ')).toHaveLength(1);
    expect(db.listActivity('   ')).toEqual([]);
    expect(() => {
      db.appendActivity('  ', 'BAD', {}, 1);
    }).toThrow();
    db.close();

    // Insert legacy untrimmed rows directly in SQLite and verify read trimming.
    const legacyUuid = '44444444-4444-4444-8444-444444444444';
    const rawDb = new Database(dbPath);
    rawDb
      .prepare(
        `INSERT INTO sessions (
          id, title, cwd, is_worktree, status, current_action,
          context_usage_pct, dirty_files, conflict_with_session_ids,
          parent_session_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        '  legacy-sess  ',
        'Legacy',
        '/workspace/legacy',
        0,
        'idle',
        '',
        0,
        '[]',
        '["  legacy-peer  "]',
        '  legacy-parent  ',
        2_000,
      );
    rawDb
      .prepare(
        `INSERT INTO approvals (
          id, session_id, cwd, tool_name, tool_input, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ` ${legacyUuid} `,
        ' legacy-sess ',
        '/workspace/legacy',
        'read_file',
        '{}',
        'pending',
        2_500,
      );
    rawDb.close();

    const reopened = new DaemonDatabase(dbPath);
    const legacySession = reopened
      .listSessions()
      .find((s) => s.id === 'legacy-sess');
    expect(legacySession).toMatchObject({
      id: 'legacy-sess',
      parentSessionId: 'legacy-parent',
      conflictWithSessionIds: ['legacy-peer'],
    });
    const legacyApproval = reopened
      .listApprovals()
      .find((a) => a.id === legacyUuid);
    expect(legacyApproval).toMatchObject({
      id: legacyUuid,
      sessionId: 'legacy-sess',
    });
    reopened.close();
  });
});
