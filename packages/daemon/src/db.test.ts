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
});
