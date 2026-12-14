import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { DEFAULT_MAX_RESOLVED_APPROVALS, DaemonDatabase } from './db.js';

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

  it('supports :memory: mode with tokenCount and approval reason', () => {
    const db = new DaemonDatabase(':memory:');
    const session: SessionState = {
      id: 'mem-1',
      title: 'Memory Session',
      cwd: '/workspace/mem',
      isWorktree: false,
      status: 'running',
      currentAction: 'Indexing',
      contextUsagePct: 55,
      tokenCount: 12_345,
      dirtyFiles: [],
      conflictWithSessionIds: [],
      updatedAt: 1_000,
    };
    const approval: ApprovalRequest = {
      id: '33333333-3333-4333-8333-333333333333',
      sessionId: 'mem-1',
      cwd: '/workspace/mem',
      toolName: 'write_file',
      toolInput: { path: 'a.ts' },
      status: 'approved',
      reason: 'Safe test edit',
      createdAt: 1_500,
    };

    db.runInTransaction(() => {
      db.upsertSession(session);
      db.upsertApproval(approval);
      db.appendActivity('mem-1', 'APPROVAL_DECIDED', { ok: true }, 1_500);
    });

    expect(db.getSession('mem-1')).toEqual(session);
    expect(db.listSessions()).toEqual([session]);
    expect(db.listApprovals()).toEqual([approval]);
    expect(db.listActivity('mem-1')).toHaveLength(1);
    db.close();
  });

  it('skips corrupted approval rows and warns in listApprovals()', () => {
    const dbPath = createTempDbPath();
    const db = new DaemonDatabase(dbPath);
    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    db.upsertSession({
      id: 'sess-approval',
      title: 'Approval Session',
      cwd: '/workspace/app',
      isWorktree: false,
      status: 'blocked',
      currentAction: 'Waiting',
      contextUsagePct: 10,
      dirtyFiles: [],
      conflictWithSessionIds: [],
      updatedAt: 1_000,
    });

    const validApproval: ApprovalRequest = {
      id: '44444444-4444-4444-8444-444444444444',
      sessionId: 'sess-approval',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: { command: 'pnpm test' },
      status: 'rejected',
      reason: 'User declined',
      createdAt: 2_000,
    };
    db.upsertApproval(validApproval);
    db.close();

    const rawDb = new Database(dbPath);
    const insertRaw = rawDb.prepare(`
      INSERT INTO approvals (
        id, session_id, cwd, tool_name, tool_input, status, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertRaw.run(
      '55555555-5555-4555-8555-555555555555',
      'sess-approval',
      '/workspace/app',
      'run_command',
      '{broken',
      'pending',
      null,
      2_100,
    );
    insertRaw.run(
      '66666666-6666-4666-8666-666666666666',
      'sess-approval',
      '/workspace/app',
      'run_command',
      '{}',
      'unknown',
      null,
      2_200,
    );
    insertRaw.run(
      'not-a-uuid',
      'sess-approval',
      '/workspace/app',
      'run_command',
      '{}',
      'pending',
      null,
      2_300,
    );
    rawDb.close();

    const reopened = new DaemonDatabase(dbPath);
    expect(reopened.listApprovals()).toEqual([validApproval]);
    expect(warnSpy).toHaveBeenCalledTimes(4);
    reopened.close();
  });

  it('normalizes malformed activity payloads and enforces limit', () => {
    const dbPath = createTempDbPath();
    const db = new DaemonDatabase(dbPath);
    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    db.upsertSession({
      id: 'sess-act',
      title: 'Activity Session',
      cwd: '/workspace/act',
      isWorktree: false,
      status: 'running',
      currentAction: '',
      contextUsagePct: 0,
      dirtyFiles: [],
      conflictWithSessionIds: [],
      updatedAt: 1_000,
    });
    db.close();

    const rawDb = new Database(dbPath);
    const insertActivity = rawDb.prepare(`
      INSERT INTO activity_log (session_id, event_type, payload, created_at)
      VALUES (?, ?, ?, ?)
    `);
    insertActivity.run('sess-act', 'BAD_JSON', '{bad', 100);
    insertActivity.run('sess-act', 'ARR_JSON', '[1,2]', 200);
    insertActivity.run('sess-act', 'STR_JSON', '"text"', 300);
    insertActivity.run('sess-act', 'NULL_JSON', 'null', 400);
    rawDb.close();

    const reopened = new DaemonDatabase(dbPath);
    const malformed = reopened.listActivity('sess-act', 10);
    expect(malformed).toHaveLength(4);
    for (const entry of malformed) {
      expect(entry.payload).toEqual({});
    }
    expect(warnSpy).toHaveBeenCalled();

    for (let i = 1; i <= 5; i += 1) {
      reopened.appendActivity('sess-act', 'STEP', { step: i }, 1_000 + i);
    }
    const limited = reopened.listActivity('sess-act', 2);
    expect(limited).toHaveLength(2);
    expect(limited.map((entry) => entry.payload)).toEqual([
      { step: 5 },
      { step: 4 },
    ]);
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
    expect(DEFAULT_MAX_RESOLVED_APPROVALS).toBe(500);
    expect(
      () => new DaemonDatabase(':memory:', { maxActivityPerSession: 0 }),
    ).toThrow(RangeError);
    expect(
      () => new DaemonDatabase(':memory:', { maxActivityPerSession: -5 }),
    ).toThrow(RangeError);
    expect(
      () => new DaemonDatabase(':memory:', { maxActivityTotal: 1.5 }),
    ).toThrow(RangeError);
    expect(
      () => new DaemonDatabase(':memory:', { maxResolvedApprovals: 0 }),
    ).toThrow(RangeError);
    expect(
      () => new DaemonDatabase(':memory:', { maxResolvedApprovals: -1 }),
    ).toThrow(RangeError);
    expect(
      () => new DaemonDatabase(':memory:', { maxResolvedApprovals: 1.5 }),
    ).toThrow(RangeError);
    expect(
      () =>
        new DaemonDatabase(':memory:', { maxResolvedApprovals: Number.NaN }),
    ).toThrow(RangeError);
  });

  it('caps resolved approvals across statuses with newest-first tie-breaking and never prunes pending', () => {
    const db = new DaemonDatabase(':memory:', { maxResolvedApprovals: 3 });

    const pendingOld = '00000000-0000-4000-8000-000000000001';
    const pendingExtra1 = '00000000-0000-4000-8000-000000000002';
    const pendingExtra2 = '00000000-0000-4000-8000-000000000003';
    const pendingExtra3 = '00000000-0000-4000-8000-000000000004';
    const uuidA = '11111111-1111-4111-8111-000000000001';
    const uuidB = '11111111-1111-4111-8111-000000000002';
    const uuidC = '11111111-1111-4111-8111-000000000003';
    const uuidD = '11111111-1111-4111-8111-000000000004';
    const uuidE = '11111111-1111-4111-8111-000000000005';

    // Pending approvals exceed cap and are older than resolved ones.
    for (const [idx, id] of [
      pendingOld,
      pendingExtra1,
      pendingExtra2,
      pendingExtra3,
    ].entries()) {
      expect(
        db.upsertApproval({
          id,
          sessionId: 'sess-cap',
          cwd: '/workspace/app',
          toolName: 'run_command',
          toolInput: { idx },
          status: 'pending',
          createdAt: 100 + idx,
        }),
      ).toEqual([]);
    }

    expect(
      db.upsertApproval({
        id: uuidA,
        sessionId: 'sess-cap',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: {},
        status: 'approved',
        createdAt: 1_000,
      }),
    ).toEqual([]);
    expect(
      db.upsertApproval({
        id: uuidC,
        sessionId: 'sess-cap',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: {},
        status: 'rejected',
        createdAt: 2_000,
      }),
    ).toEqual([]);
    // Same timestamp as uuidC; id ASC tie-break puts uuidB ahead of uuidC.
    expect(
      db.upsertApproval({
        id: uuidB,
        sessionId: 'sess-cap',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: {},
        status: 'timeout',
        createdAt: 2_000,
      }),
    ).toEqual([]);

    // Adding uuidD prunes the oldest resolved approval (uuidA).
    expect(
      db.upsertApproval({
        id: uuidD,
        sessionId: 'sess-cap',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: {},
        status: 'approved',
        createdAt: 3_000,
      }),
    ).toEqual([uuidA]);

    // Adding uuidE with createdAt=2_000 ties with uuidB/uuidC; id ASC retains
    // uuidB and uuidC while pruning uuidE itself (exceeding offset 3).
    expect(
      db.upsertApproval({
        id: uuidE,
        sessionId: 'sess-cap',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: {},
        status: 'rejected',
        createdAt: 2_000,
      }),
    ).toEqual([uuidE]);

    // Inserting another pending approval never prunes existing rows.
    const pendingNew = '00000000-0000-4000-8000-000000000005';
    expect(
      db.upsertApproval({
        id: pendingNew,
        sessionId: 'sess-cap',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: {},
        status: 'pending',
        createdAt: 4_000,
      }),
    ).toEqual([]);

    expect(db.listApprovals().map((a) => a.id)).toEqual([
      pendingNew,
      uuidD,
      uuidB,
      uuidC,
      pendingExtra3,
      pendingExtra2,
      pendingExtra1,
      pendingOld,
    ]);
    db.close();
  });

  it('reverts both approval upsert and pruning on transaction rollback', () => {
    const db = new DaemonDatabase(':memory:', { maxResolvedApprovals: 2 });
    const id1 = '22222222-2222-4222-8222-000000000001';
    const id2 = '22222222-2222-4222-8222-000000000002';
    const id3 = '22222222-2222-4222-8222-000000000003';

    db.upsertApproval({
      id: id1,
      sessionId: 'sess-tx',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: {},
      status: 'approved',
      createdAt: 1_000,
    });
    db.upsertApproval({
      id: id2,
      sessionId: 'sess-tx',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: {},
      status: 'rejected',
      createdAt: 2_000,
    });

    expect(() =>
      db.runInTransaction(() => {
        db.upsertApproval({
          id: id3,
          sessionId: 'sess-tx',
          cwd: '/workspace/app',
          toolName: 'run_command',
          toolInput: {},
          status: 'timeout',
          createdAt: 3_000,
        });
        throw new Error('rollback');
      }),
    ).toThrow('rollback');

    expect(db.listApprovals().map((a) => a.id)).toEqual([id2, id1]);
    db.close();
  });

  it('trims padded IDs in pruneResolvedApprovals() and enforces lower cap on reopen', () => {
    const dbPath = createTempDbPath();
    const initial = new DaemonDatabase(dbPath, { maxResolvedApprovals: 10 });
    initial.close();

    const idOld = '33333333-3333-4333-8333-000000000001';
    const idMid = '33333333-3333-4333-8333-000000000002';
    const idNew = '33333333-3333-4333-8333-000000000003';
    const idPending = '33333333-3333-4333-8333-000000000004';

    const rawDb = new Database(dbPath);
    const insertRaw = rawDb.prepare(`
      INSERT INTO approvals (
        id, session_id, cwd, tool_name, tool_input, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    insertRaw.run(
      `  ${idOld}  `,
      'sess-reopen',
      '/workspace/app',
      'run_command',
      '{}',
      'approved',
      1_000,
    );
    insertRaw.run(
      ` ${idMid} `,
      'sess-reopen',
      '/workspace/app',
      'run_command',
      '{}',
      'rejected',
      2_000,
    );
    insertRaw.run(
      idNew,
      'sess-reopen',
      '/workspace/app',
      'run_command',
      '{}',
      'timeout',
      3_000,
    );
    insertRaw.run(
      idPending,
      'sess-reopen',
      '/workspace/app',
      'run_command',
      '{}',
      'pending',
      500,
    );
    rawDb.close();

    const reopened = new DaemonDatabase(dbPath, { maxResolvedApprovals: 1 });
    const pruned = reopened.pruneResolvedApprovals();
    expect(pruned.sort()).toEqual([idOld, idMid].sort());
    expect(reopened.listApprovals().map((a) => a.id)).toEqual([
      idNew,
      idPending,
    ]);
    expect(reopened.pruneResolvedApprovals()).toEqual([]);
    reopened.close();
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

  it('deduplicates legacy untrimmed approvals preferring resolved over pending and cleans up SQLite in normalizeLegacyApprovals()', () => {
    const dbPath = createTempDbPath();
    const db = new DaemonDatabase(dbPath);
    db.close();

    const uuidDupTimeout = '55555555-5555-4555-8555-555555555555';
    const uuidTabPending = '66666666-6666-4666-8666-666666666666';
    const uuidDupApproved = '77777777-7777-4777-8777-777777777777';

    const rawDb = new Database(dbPath);
    const insertRaw = rawDb.prepare(`
      INSERT INTO approvals (
        id, session_id, cwd, tool_name, tool_input, status, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // Duplicate pair 1: space-padded pending + canonical timeout.
    insertRaw.run(
      `  ${uuidDupTimeout}  `,
      '  sess-1  ',
      '/workspace/app',
      'run_command',
      '{}',
      'pending',
      null,
      1_000,
    );
    insertRaw.run(
      uuidDupTimeout,
      'sess-1',
      '/workspace/app',
      'run_command',
      '{}',
      'timeout',
      'Daemon restarted',
      1_000,
    );
    // Single row with tab/newline padded id and session_id.
    insertRaw.run(
      `\t${uuidTabPending}\n`,
      '\tsess-2\n',
      '/workspace/app',
      'write_file',
      '{}',
      'pending',
      null,
      2_000,
    );
    // Duplicate pair 2: untrimmed approved + canonical pending.
    insertRaw.run(
      ` ${uuidDupApproved} `,
      ' sess-3 ',
      '/workspace/app',
      'read_file',
      '{}',
      'approved',
      null,
      3_000,
    );
    insertRaw.run(
      uuidDupApproved,
      'sess-3',
      '/workspace/app',
      'read_file',
      '{}',
      'pending',
      null,
      3_000,
    );
    rawDb.close();

    const reopened = new DaemonDatabase(dbPath);

    // Read-only listApprovals() deduplicates and prefers resolved without
    // mutating SQLite.
    const listed = reopened.listApprovals();
    expect(
      listed.map((item) => ({
        id: item.id,
        sessionId: item.sessionId,
        status: item.status,
      })),
    ).toEqual([
      { id: uuidDupApproved, sessionId: 'sess-3', status: 'approved' },
      { id: uuidTabPending, sessionId: 'sess-2', status: 'pending' },
      { id: uuidDupTimeout, sessionId: 'sess-1', status: 'timeout' },
    ]);

    const rawBeforeNormalize = new Database(dbPath, { readonly: true });
    const countBefore = rawBeforeNormalize
      .prepare('SELECT COUNT(*) as count FROM approvals')
      .get() as { count: number };
    rawBeforeNormalize.close();
    expect(countBefore.count).toBe(5);

    const normalized = reopened.normalizeLegacyApprovals();
    expect(normalized).toEqual(listed);

    const rawAfterNormalize = new Database(dbPath, { readonly: true });
    const rowsAfter = rawAfterNormalize
      .prepare('SELECT id, session_id, status FROM approvals ORDER BY id ASC')
      .all() as Array<{ id: string; session_id: string; status: string }>;
    rawAfterNormalize.close();
    expect(rowsAfter).toEqual([
      { id: uuidDupTimeout, session_id: 'sess-1', status: 'timeout' },
      { id: uuidTabPending, session_id: 'sess-2', status: 'pending' },
      { id: uuidDupApproved, session_id: 'sess-3', status: 'approved' },
    ]);

    const txSpy = vi.spyOn(reopened, 'runInTransaction');
    expect(reopened.normalizeLegacyApprovals()).toEqual(listed);
    expect(txSpy).not.toHaveBeenCalled();

    reopened.close();
  });
});
