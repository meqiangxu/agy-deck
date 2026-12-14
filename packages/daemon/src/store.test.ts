import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonDatabase } from './db.js';
import { DaemonStore } from './store.js';

const tempDirs: string[] = [];
const openDbs: DaemonDatabase[] = [];

function createTempProjectsCache(entries: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-test-'));
  tempDirs.push(dir);
  const filePath = path.join(dir, 'projects.json');
  fs.writeFileSync(filePath, JSON.stringify(entries), 'utf8');
  return filePath;
}

function createStore(now = 5_000): {
  db: DaemonDatabase;
  store: DaemonStore;
} {
  const db = new DaemonDatabase(':memory:');
  openDbs.push(db);
  const store = new DaemonStore({ db, now: () => now });
  return { db, store };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('DaemonStore', () => {
  it('applies title fallback precedence in ingestStatus()', () => {
    const { store } = createStore();
    const cachePath = createTempProjectsCache([
      { path: '/workspace/alpha', name: 'Alpha Project' },
    ]);
    store.hydrate(cachePath);

    // 3. Omitted title with no existing uses projects.json title.
    const fromCache = store.ingestStatus({
      id: 's1',
      cwd: '/workspace/alpha',
    });
    expect(fromCache.title).toBe('Alpha Project');

    // 2. Whitespace-only title preserves existing non-empty title.
    const preserved = store.ingestStatus({
      id: 's1',
      cwd: '/workspace/alpha',
      title: '   ',
    });
    expect(preserved.title).toBe('Alpha Project');

    // 1. Explicit non-empty title overrides existing and projects.json.
    const overridden = store.ingestStatus({
      id: 's1',
      cwd: '/workspace/alpha',
      title: 'Custom Override',
    });
    expect(overridden.title).toBe('Custom Override');

    // 4. Falls back to basename(cwd), or cwd itself for '/'.
    const basenameFallback = store.ingestStatus({
      id: 's2',
      cwd: '/workspace/beta-service',
    });
    expect(basenameFallback.title).toBe('beta-service');

    const rootFallback = store.ingestStatus({
      id: 's3',
      cwd: '/',
    });
    expect(rootFallback.title).toBe('/');
  });

  it('enriches blank titles from projects.json on hydrate and persists', () => {
    const { db, store } = createStore();
    const cachePath = createTempProjectsCache([
      {
        path: '/workspace/gamma',
        name: 'Gamma App',
        repoRoot: '/workspace/gamma',
        branch: 'main',
      },
    ]);

    db.upsertSession({
      id: 'empty-title',
      title: '',
      cwd: '/workspace/gamma',
      isWorktree: false,
      status: 'idle',
      currentAction: '',
      contextUsagePct: 0,
      dirtyFiles: [],
      conflictWithSessionIds: [],
      updatedAt: 1_000,
    });
    db.upsertSession({
      id: 'blank-title',
      title: '   ',
      cwd: '/workspace/gamma',
      isWorktree: false,
      status: 'idle',
      currentAction: '',
      contextUsagePct: 0,
      dirtyFiles: [],
      conflictWithSessionIds: [],
      updatedAt: 2_000,
    });
    db.upsertSession({
      id: 'keep-title',
      title: 'Keep Me',
      cwd: '/workspace/gamma',
      repoRoot: '/workspace/gamma',
      branch: 'feat/keep',
      isWorktree: false,
      status: 'idle',
      currentAction: '',
      contextUsagePct: 0,
      dirtyFiles: [],
      conflictWithSessionIds: [],
      updatedAt: 3_000,
    });

    store.hydrate(cachePath);

    expect(store.getSession('empty-title')?.title).toBe('Gamma App');
    expect(store.getSession('empty-title')?.repoRoot).toBe('/workspace/gamma');
    expect(store.getSession('empty-title')?.branch).toBe('main');
    expect(store.getSession('blank-title')?.title).toBe('Gamma App');
    expect(store.getSession('keep-title')?.title).toBe('Keep Me');

    // Persisted back to SQLite.
    expect(db.getSession('empty-title')?.title).toBe('Gamma App');
    expect(db.getSession('blank-title')?.title).toBe('Gamma App');
    expect(db.getSession('keep-title')?.title).toBe('Keep Me');

    expect(store.getKnownProjects()).toHaveLength(1);
    expect(store.getKnownProjects()[0]?.title).toBe('Gamma App');
  });

  it('skips DB transaction in hydrate when no sessions need enrichment', () => {
    const { db, store } = createStore();
    const cachePath = createTempProjectsCache([
      { path: '/workspace/delta', name: 'Delta' },
    ]);

    db.upsertSession({
      id: 'already-complete',
      title: 'Delta',
      cwd: '/workspace/delta',
      isWorktree: false,
      status: 'idle',
      currentAction: '',
      contextUsagePct: 0,
      dirtyFiles: [],
      conflictWithSessionIds: [],
      updatedAt: 1_000,
    });

    const txSpy = vi.spyOn(db, 'runInTransaction');
    store.hydrate(cachePath);
    expect(txSpy).not.toHaveBeenCalled();
  });

  it('handles unknown archiveSession and no-op downgradeStaleRunningSessions', () => {
    const { db, store } = createStore(10_000);
    expect(store.archiveSession('missing-id')).toBeUndefined();

    store.ingestStatus({
      id: 'fresh-running',
      cwd: '/workspace/app',
      status: 'running',
      updatedAt: 9_000,
    });

    const txSpy = vi.spyOn(db, 'runInTransaction');
    expect(store.downgradeStaleRunningSessions(15_000)).toEqual([]);
    expect(txSpy).not.toHaveBeenCalled();
  });
});
