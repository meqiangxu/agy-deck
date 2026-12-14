import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approvalRequestSchema, sessionStateSchema } from '@agy-deck/shared';
import { DaemonDatabase } from './db.js';
import { DaemonStore } from './store.js';

const tempDirs: string[] = [];

function createTempProjectsCache(data?: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-test-'));
  tempDirs.push(dir);
  const cachePath = path.join(dir, 'projects.json');
  if (data !== undefined) {
    fs.writeFileSync(cachePath, JSON.stringify(data), 'utf8');
  }
  return cachePath;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('DaemonStore', () => {
  it('deduplicates SESSION_INGEST on unchanged heartbeats', () => {
    let clock = 1_000;
    const db = new DaemonDatabase(':memory:');
    const store = new DaemonStore({ db, now: () => clock });

    store.ingestStatus({
      id: 'sess-1',
      cwd: '/workspace/acme',
      branch: 'main',
      status: 'running',
      currentAction: 'Editing store.ts',
      contextUsagePct: 10,
      tokenCount: 1_000,
      dirtyFiles: ['a.ts'],
    });
    expect(db.listActivity('sess-1', 20)).toHaveLength(1);

    clock = 2_000;
    store.ingestStatus({
      id: 'sess-1',
      cwd: '/workspace/acme',
      contextUsagePct: 25,
      tokenCount: 2_500,
      dirtyFiles: ['a.ts', 'b.ts'],
    });
    expect(db.listActivity('sess-1', 20)).toHaveLength(1);
    expect(store.getSession('sess-1')?.updatedAt).toBe(2_000);
    expect(store.getSession('sess-1')?.tokenCount).toBe(2_500);

    clock = 3_000;
    store.ingestStatus({
      id: 'sess-1',
      cwd: '/workspace/acme',
      currentAction: 'Running tests',
    });
    expect(db.listActivity('sess-1', 20)).toHaveLength(2);

    clock = 4_000;
    store.ingestStatus({
      id: 'sess-1',
      cwd: '/workspace/acme',
      status: 'idle',
    });
    expect(db.listActivity('sess-1', 20)).toHaveLength(3);

    clock = 5_000;
    store.ingestStatus({
      id: 'sess-1',
      cwd: '/workspace/acme',
      branch: 'feat/perf',
    });
    expect(db.listActivity('sess-1', 20)).toHaveLength(4);

    clock = 6_000;
    store.ingestStatus({
      id: 'sess-1',
      cwd: '/workspace/acme-wt',
    });
    expect(db.listActivity('sess-1', 20)).toHaveLength(5);

    db.close();
  });

  it('keeps blocked status on omitted status heartbeat without duplicate log', () => {
    const db = new DaemonDatabase(':memory:');
    const store = new DaemonStore({ db, now: () => 1_000 });

    store.ingestStatus({
      id: 'blocked-1',
      cwd: '/workspace/acme',
      status: 'blocked',
      currentAction: 'Waiting for approval',
    });
    expect(db.listActivity('blocked-1', 10)).toHaveLength(1);

    const updated = store.ingestStatus({
      id: 'blocked-1',
      cwd: '/workspace/acme',
      contextUsagePct: 50,
    });
    expect(updated.status).toBe('blocked');
    expect(db.listActivity('blocked-1', 10)).toHaveLength(1);

    db.close();
  });

  it('omits absent optional properties, clones arrays, and stays schema-valid', () => {
    const db = new DaemonDatabase(':memory:');
    const store = new DaemonStore({ db, now: () => 50_000 });

    const dirtyFiles = ['src/a.ts'];
    const ingested = store.ingestStatus({
      id: 'sess-opt',
      cwd: '/workspace/repo',
      dirtyFiles,
    });
    dirtyFiles.push('src/mutated.ts');

    expect('repoRoot' in ingested).toBe(false);
    expect('branch' in ingested).toBe(false);
    expect('tokenCount' in ingested).toBe(false);
    expect('parentSessionId' in ingested).toBe(false);
    expect(ingested.dirtyFiles).toEqual(['src/a.ts']);
    expect(() => sessionStateSchema.parse(ingested)).not.toThrow();

    const cachePath = createTempProjectsCache([
      {
        path: '/workspace/repo',
        name: 'Repo',
        repoRoot: '/workspace/repo',
        branch: 'main',
      },
    ]);
    db.upsertSession({
      id: 'hydrate-1',
      title: '',
      cwd: '/workspace/repo',
      isWorktree: false,
      status: 'idle',
      currentAction: '',
      contextUsagePct: 0,
      dirtyFiles: ['x.ts'],
      conflictWithSessionIds: ['sess-opt'],
      updatedAt: 4_000,
    });
    store.hydrate(cachePath);
    const hydrated = store.getSession('hydrate-1');
    expect(hydrated).toBeDefined();
    expect(hydrated?.title).toBe('Repo');
    expect(() => sessionStateSchema.parse(hydrated)).not.toThrow();

    const archived = store.archiveSession('sess-opt');
    expect(archived?.status).toBe('archived');
    expect(() => sessionStateSchema.parse(archived)).not.toThrow();
    expect(store.getSession('hydrate-1')?.conflictWithSessionIds).toEqual([]);

    const running = store.ingestStatus({
      id: 'stale-1',
      cwd: '/workspace/repo',
      status: 'running',
      updatedAt: 1_000,
    });
    expect(running.status).toBe('running');
    const downgraded = store.downgradeStaleRunningSessions(1_000);
    expect(downgraded).toHaveLength(1);
    expect(() => sessionStateSchema.parse(downgraded[0])).not.toThrow();

    const mock = store.seedMockData();
    for (const session of mock.sessions) {
      expect(() => sessionStateSchema.parse(session)).not.toThrow();
    }
    for (const approval of mock.approvals) {
      expect(() => approvalRequestSchema.parse(approval)).not.toThrow();
    }

    db.close();
  });
});
