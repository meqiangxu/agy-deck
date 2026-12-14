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
});
