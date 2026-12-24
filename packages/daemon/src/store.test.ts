import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS,
  type WsEvent,
  approvalRequestSchema,
  sessionStateSchema,
} from '@agy-deck/shared';
import { ApprovalQueue } from './approval-queue.js';
import { DaemonDatabase } from './db.js';
import { DaemonStore } from './store.js';

interface TestContext {
  tempDirs: string[];
  dbs: DaemonDatabase[];
}

const ctx: TestContext = {
  tempDirs: [],
  dbs: [],
};

function createTempProjectsCache(data?: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-test-'));
  ctx.tempDirs.push(dir);
  const cachePath = path.join(dir, 'projects.json');
  if (data !== undefined) {
    fs.writeFileSync(cachePath, JSON.stringify(data), 'utf8');
  }
  return cachePath;
}

function createStore(initialNow = 5_000): {
  store: DaemonStore;
  db: DaemonDatabase;
  events: WsEvent[];
  projectsCachePath: string;
  advanceTime: (deltaMs: number) => number;
  setNow: (nextNow: number) => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-test-'));
  ctx.tempDirs.push(dir);
  const db = new DaemonDatabase(path.join(dir, 'daemon.db'));
  ctx.dbs.push(db);
  const events: WsEvent[] = [];
  let currentNow = initialNow;

  const store = new DaemonStore({
    db,
    now: () => currentNow,
    onEvent: (event) => {
      events.push(event);
    },
  });

  return {
    store,
    db,
    events,
    projectsCachePath: path.join(dir, 'missing-projects.json'),
    advanceTime: (deltaMs: number): number => {
      currentNow += deltaMs;
      return currentNow;
    },
    setNow: (nextNow: number): void => {
      currentNow = nextNow;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of ctx.dbs.splice(0)) {
    db.close();
  }
  for (const dir of ctx.tempDirs.splice(0)) {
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
    let clock = 50_000;
    const db = new DaemonDatabase(':memory:');
    const store = new DaemonStore({ db, now: () => clock });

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
    });
    expect(running.status).toBe('running');
    clock += 1_000;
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

describe('DaemonStore heartbeat and timestamp hardening', () => {
  it('handles seconds-unit updatedAt without premature idle downgrade', () => {
    const startNow = 1_700_000_005_000;
    const { store, advanceTime } = createStore(startNow);

    const ingested = store.ingestStatus({
      id: 'sec-session',
      cwd: '/workspace/app',
      status: 'running',
      currentAction: 'Building',
      updatedAt: 1_700_000_000,
    });

    expect(ingested.status).toBe('running');
    expect(ingested.updatedAt).toBe(startNow);

    advanceTime(1_000);
    expect(
      store.downgradeStaleRunningSessions(DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS),
    ).toEqual([]);
    expect(store.getSession('sec-session')?.status).toBe('running');

    advanceTime(13_000);
    expect(
      store.downgradeStaleRunningSessions(DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS),
    ).toEqual([]);
    expect(store.getSession('sec-session')?.status).toBe('running');

    const idleAt = advanceTime(1_000);
    const downgraded = store.downgradeStaleRunningSessions(
      DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS,
    );
    expect(downgraded).toHaveLength(1);
    expect(downgraded[0]?.status).toBe('idle');
    expect(downgraded[0]?.updatedAt).toBe(idleAt);
  });

  it('downgrades future-skewed sessions after idleTimeoutMs and resumes', () => {
    const startNow = 1_700_000_000_000;
    const { store, events, advanceTime } = createStore(startNow);

    const ingested = store.ingestStatus({
      id: 'future-session',
      cwd: '/workspace/app',
      status: 'running',
      currentAction: 'Testing',
      updatedAt: startNow + 600_000,
    });
    expect(ingested.updatedAt).toBe(startNow);

    advanceTime(15_000);
    const downgraded = store.downgradeStaleRunningSessions(
      DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS,
    );
    expect(downgraded).toHaveLength(1);
    expect(downgraded[0]?.status).toBe('idle');

    // Resuming with a correct daemon-aligned updatedAt must not be blocked.
    const resumedAt = advanceTime(5_000);
    const eventsBeforeResume = events.length;
    const resumed = store.ingestStatus({
      id: 'future-session',
      cwd: '/workspace/app',
      status: 'running',
      currentAction: 'Resumed with clock',
      updatedAt: resumedAt,
    });
    expect(resumed.status).toBe('running');
    expect(resumed.currentAction).toBe('Resumed with clock');
    expect(resumed.updatedAt).toBe(resumedAt);
    expect(events).toHaveLength(eventsBeforeResume + 1);

    // Extreme future skew (MAX_SAFE_INTEGER) also cannot poison recovery.
    const maxSkewAt = advanceTime(1_000);
    const maxSkewed = store.ingestStatus({
      id: 'future-session',
      cwd: '/workspace/app',
      status: 'running',
      currentAction: 'Max skew',
      updatedAt: Number.MAX_SAFE_INTEGER,
    });
    expect(maxSkewed.updatedAt).toBe(maxSkewAt);

    const recoveredAt = advanceTime(1_000);
    const recovered = store.ingestStatus({
      id: 'future-session',
      cwd: '/workspace/app',
      status: 'running',
      currentAction: 'Recovered after max skew',
      updatedAt: recoveredAt,
    });
    expect(recovered.status).toBe('running');
    expect(recovered.currentAction).toBe('Recovered after max skew');
    expect(recovered.updatedAt).toBe(recoveredAt);
  });

  it('ignores out-of-order heartbeats without mutating state or timer', () => {
    const startNow = 1_700_000_020_000;
    const { store, db, events, advanceTime } = createStore(startNow);

    const newer = store.ingestStatus({
      id: 'ooo-session',
      cwd: '/workspace/app',
      status: 'running',
      currentAction: 'Step 2',
      contextUsagePct: 60,
      updatedAt: startNow,
    });
    expect(events).toHaveLength(1);

    const staleAt = advanceTime(10_000);
    const staleResult = store.ingestStatus({
      id: 'ooo-session',
      cwd: '/workspace/app',
      status: 'blocked',
      currentAction: 'Step 1 (stale)',
      contextUsagePct: 10,
      updatedAt: startNow - 5_000,
    });

    expect(staleResult).toEqual(newer);
    expect(store.getSession('ooo-session')).toEqual(newer);
    expect(events).toHaveLength(1);
    expect(db.listActivity('ooo-session')).toHaveLength(1);
    expect(staleAt).toBe(startNow + 10_000);

    // Out-of-order heartbeat must not refresh the idle watchdog timer.
    advanceTime(5_000);
    const downgraded = store.downgradeStaleRunningSessions(
      DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS,
    );
    expect(downgraded).toHaveLength(1);
    expect(downgraded[0]?.status).toBe('idle');
  });

  it('accepts equal client timestamps and monotonic slow-clock updates', () => {
    const startNow = 1_700_000_050_000;
    const { store, advanceTime } = createStore(startNow);
    const clientSec = 1_700_000_000;

    const first = store.ingestStatus({
      id: 'slow-clock',
      cwd: '/workspace/app',
      currentAction: 'Action A',
      updatedAt: clientSec,
    });
    expect(first.updatedAt).toBe(startNow);

    const secondAt = advanceTime(500);
    const second = store.ingestStatus({
      id: 'slow-clock',
      cwd: '/workspace/app',
      currentAction: 'Action B',
      updatedAt: clientSec,
    });
    expect(second.currentAction).toBe('Action B');
    expect(second.updatedAt).toBe(secondAt);

    const thirdAt = advanceTime(1_000);
    const third = store.ingestStatus({
      id: 'slow-clock',
      cwd: '/workspace/app',
      currentAction: 'Action C',
      updatedAt: clientSec + 1,
    });
    expect(third.currentAction).toBe('Action C');
    expect(third.updatedAt).toBe(thirdAt);
  });

  it('orders mixed seconds and millisecond client timestamps consistently', () => {
    const startNow = 1_700_000_010_000;
    const { store, advanceTime } = createStore(startNow);

    const first = store.ingestStatus({
      id: 'mixed-units',
      cwd: '/workspace/app',
      currentAction: 'ms update',
      updatedAt: 1_700_000_005_000,
    });

    advanceTime(1_000);
    const staleSeconds = store.ingestStatus({
      id: 'mixed-units',
      cwd: '/workspace/app',
      currentAction: 'stale sec',
      updatedAt: 1_700_000_004,
    });
    expect(staleSeconds).toEqual(first);

    const nextAt = advanceTime(1_000);
    const newerSeconds = store.ingestStatus({
      id: 'mixed-units',
      cwd: '/workspace/app',
      currentAction: 'newer sec',
      updatedAt: 1_700_000_006,
    });
    expect(newerSeconds.currentAction).toBe('newer sec');
    expect(newerSeconds.updatedAt).toBe(nextAt);
  });

  it('clamps legacy seconds and future-skewed rows during hydration', () => {
    const hydratedNow = 1_700_000_100_000;
    const { store, db, projectsCachePath, advanceTime } =
      createStore(hydratedNow);

    db.upsertSession(
      sessionStateSchema.parse({
        id: 'legacy-seconds',
        title: 'Legacy Seconds',
        cwd: '/workspace/sec',
        isWorktree: false,
        status: 'running',
        currentAction: 'Working',
        contextUsagePct: 10,
        dirtyFiles: [],
        conflictWithSessionIds: [],
        updatedAt: 1_700_000_095,
      }),
    );

    db.upsertSession(
      sessionStateSchema.parse({
        id: 'legacy-future',
        title: 'Legacy Future',
        cwd: '/workspace/fut',
        isWorktree: false,
        status: 'running',
        currentAction: 'Working',
        contextUsagePct: 20,
        dirtyFiles: [],
        conflictWithSessionIds: [],
        updatedAt: hydratedNow + 600_000,
      }),
    );

    store.hydrate(projectsCachePath);

    advanceTime(4_000);
    expect(
      store.downgradeStaleRunningSessions(DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS),
    ).toEqual([]);

    // At +10s from hydratedNow (15s since legacy-seconds 1_700_000_095_000),
    // legacy-seconds downgrades while legacy-future (clamped to hydratedNow)
    // stays running until +15s from hydratedNow.
    advanceTime(6_000);
    const firstBatch = store.downgradeStaleRunningSessions(
      DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS,
    );
    expect(firstBatch.map((session) => session.id)).toEqual(['legacy-seconds']);

    advanceTime(5_000);
    const secondBatch = store.downgradeStaleRunningSessions(
      DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS,
    );
    expect(secondBatch.map((session) => session.id)).toEqual(['legacy-future']);
  });

  it('applies git probe results, updates conflicts, omits optional keys on not_git, and preserves heartbeat', () => {
    const { store, events, advanceTime, setNow } = createStore(1_000);
    store.hydrate(path.join(os.tmpdir(), 'missing-projects-store.json'));

    store.ingestStatus({ id: 's1', cwd: '/repo/main' });
    store.ingestStatus({ id: 's2', cwd: '/repo/wt' });
    events.length = 0;

    setNow(5_000);
    const firstChanged = store.applyGitProbeResults(
      new Map([
        [
          '/repo/main',
          {
            kind: 'git',
            cwd: '/repo/main',
            isGitRepo: true,
            repoRoot: '/repo/main',
            worktreeRoot: '/repo/main',
            branch: 'main',
            isWorktree: false,
            dirtyFiles: ['src/shared.ts'],
            worktrees: [],
          },
        ],
        [
          '/repo/wt',
          {
            kind: 'git',
            cwd: '/repo/wt',
            isGitRepo: true,
            repoRoot: '/repo/main',
            worktreeRoot: '/repo/wt',
            branch: 'feat/wt',
            isWorktree: true,
            dirtyFiles: ['src/shared.ts'],
            worktrees: [],
          },
        ],
      ]),
    );

    expect(firstChanged).toHaveLength(2);
    expect(store.getSession('s1')?.conflictWithSessionIds).toEqual(['s2']);
    expect(store.getSession('s2')?.conflictWithSessionIds).toEqual(['s1']);
    expect(events.filter((e) => e.type === 'SESSION_UPSERT')).toHaveLength(2);

    // Unchanged probe results are a no-op.
    events.length = 0;
    const noOp = store.applyGitProbeResults(
      new Map([
        [
          '/repo/main',
          {
            kind: 'git',
            cwd: '/repo/main',
            isGitRepo: true,
            repoRoot: '/repo/main',
            worktreeRoot: '/repo/main',
            branch: 'main',
            isWorktree: false,
            dirtyFiles: ['src/shared.ts'],
            worktrees: [],
          },
        ],
      ]),
    );
    expect(noOp).toEqual([]);
    expect(events).toHaveLength(0);

    // Watchdog still downgrades s1/s2 based on original ingest heartbeat
    // (1_000), not the probe timestamp (5_000).
    setNow(1_000 + DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS);
    const downgraded = store.downgradeStaleRunningSessions(
      DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS,
    );
    expect(downgraded.map((s) => s.id).sort()).toEqual(['s1', 's2']);

    // Transitioning a session to not_git clears optional keys and peer
    // conflicts.
    advanceTime(1_000);
    store.applyGitProbeResults(
      new Map([
        [
          '/repo/wt',
          {
            kind: 'not_git',
            cwd: '/repo/wt',
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
      ]),
    );
    const s2After = store.getSession('s2');
    expect(s2After?.repoRoot).toBeUndefined();
    expect(s2After?.branch).toBeUndefined();
    expect('repoRoot' in (s2After ?? {})).toBe(false);
    expect('branch' in (s2After ?? {})).toBe(false);
    expect(s2After?.isWorktree).toBe(false);
    expect(s2After?.dirtyFiles).toEqual([]);
    expect(store.getSession('s1')?.conflictWithSessionIds).toEqual([]);
  });

  it('invokes onSessionCwdChange only on new active session, cwd change, or unarchive', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cwd-cb-'));
    ctx.tempDirs.push(dir);
    const db = new DaemonDatabase(path.join(dir, 'daemon.db'));
    ctx.dbs.push(db);

    const triggeredCwds: string[] = [];
    const store = new DaemonStore({
      db,
      now: () => 2_000,
      onSessionCwdChange: (session) => {
        triggeredCwds.push(session.cwd);
      },
    });
    store.hydrate(path.join(dir, 'missing.json'));

    store.ingestStatus({ id: 's1', cwd: '/workspace/a' });
    store.ingestStatus({ id: 's1', cwd: '/workspace/a', currentAction: 'Run' });
    store.ingestStatus({ id: 's1', cwd: '/workspace/b' });
    store.archiveSession('s1');
    store.ingestStatus({ id: 's1', cwd: '/workspace/b', status: 'running' });

    expect(triggeredCwds).toEqual([
      '/workspace/a',
      '/workspace/b',
      '/workspace/b',
    ]);
  });

  it('clears Git state and peer conflicts on invalid_cwd, preserves on error, and clears on cwd change', () => {
    const { store, events } = createStore(1_000);
    store.hydrate(path.join(os.tmpdir(), 'missing-projects-invalid.json'));

    store.ingestStatus({ id: 's1', cwd: '/repo/main' });
    store.ingestStatus({ id: 's2', cwd: '/repo/wt' });
    store.applyGitProbeResults(
      new Map([
        [
          '/repo/main',
          {
            kind: 'git',
            cwd: '/repo/main',
            isGitRepo: true,
            repoRoot: '/repo/main',
            worktreeRoot: '/repo/main',
            branch: 'main',
            isWorktree: false,
            dirtyFiles: ['src/shared.ts'],
            worktrees: [],
          },
        ],
        [
          '/repo/wt',
          {
            kind: 'git',
            cwd: '/repo/wt',
            isGitRepo: true,
            repoRoot: '/repo/main',
            worktreeRoot: '/repo/wt',
            branch: 'feat/wt',
            isWorktree: true,
            dirtyFiles: ['src/shared.ts'],
            worktrees: [],
          },
        ],
      ]),
    );
    expect(store.getSession('s1')?.conflictWithSessionIds).toEqual(['s2']);
    expect(store.getSession('s2')?.conflictWithSessionIds).toEqual(['s1']);

    // Transient 'error' keeps last known Git state and conflicts.
    events.length = 0;
    const errorChanged = store.applyGitProbeResults(
      new Map([
        [
          '/repo/wt',
          {
            kind: 'error',
            cwd: '/repo/wt',
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
            error: 'timeout',
          },
        ],
      ]),
    );
    expect(errorChanged).toEqual([]);
    expect(store.getSession('s2')?.dirtyFiles).toEqual(['src/shared.ts']);
    expect(store.getSession('s1')?.conflictWithSessionIds).toEqual(['s2']);

    // 'invalid_cwd' clears Git fields and peer conflicts with SESSION_UPSERT.
    events.length = 0;
    const invalidChanged = store.applyGitProbeResults(
      new Map([
        [
          '/repo/wt',
          {
            kind: 'invalid_cwd',
            cwd: '/repo/wt',
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
      ]),
    );
    expect(invalidChanged.map((s) => s.id).sort()).toEqual(['s1', 's2']);
    expect(store.getSession('s2')?.repoRoot).toBeUndefined();
    expect(store.getSession('s2')?.branch).toBeUndefined();
    expect(store.getSession('s2')?.isWorktree).toBe(false);
    expect(store.getSession('s2')?.dirtyFiles).toEqual([]);
    expect(store.getSession('s2')?.conflictWithSessionIds).toEqual([]);
    expect(store.getSession('s1')?.conflictWithSessionIds).toEqual([]);
    expect(events.filter((e) => e.type === 'SESSION_UPSERT')).toHaveLength(2);

    // Changing cwd on ingest clears stale Git fields from the old cwd.
    const moved = store.ingestStatus({ id: 's1', cwd: '/repo/other' });
    expect(moved.repoRoot).toBeUndefined();
    expect(moved.branch).toBeUndefined();
    expect(moved.isWorktree).toBe(false);
    expect(moved.dirtyFiles).toEqual([]);
  });

  it('invokes onSessionArchive when an active session transitions to archived', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-archive-'));
    ctx.tempDirs.push(dir);
    const db = new DaemonDatabase(path.join(dir, 'daemon.db'));
    ctx.dbs.push(db);

    const archivedIds: string[] = [];
    const store = new DaemonStore({
      db,
      now: () => 2_000,
      onSessionArchive: (session) => {
        archivedIds.push(session.id);
      },
    });
    store.hydrate(path.join(dir, 'missing.json'));

    store.ingestStatus({ id: 's1', cwd: '/workspace/a', status: 'running' });
    store.ingestStatus({ id: 's2', cwd: '/workspace/b', status: 'idle' });

    expect(store.archiveSession('missing')).toBeUndefined();
    expect(archivedIds).toEqual([]);

    store.archiveSession('s1');
    expect(archivedIds).toEqual(['s1']);

    // Archiving an already-archived session does not re-fire.
    store.archiveSession('s1');
    expect(archivedIds).toEqual(['s1']);

    // Ingesting status='archived' on an active session fires once.
    store.ingestStatus({ id: 's2', cwd: '/workspace/b', status: 'archived' });
    expect(archivedIds).toEqual(['s1', 's2']);

    store.ingestStatus({ id: 's2', cwd: '/workspace/b', status: 'archived' });
    expect(archivedIds).toEqual(['s1', 's2']);
  });

  it('preserves probed Git state across heartbeats and hydrate, resetting on cwd change', () => {
    const { store, db, events, projectsCachePath, advanceTime } =
      createStore(1_000);
    store.hydrate(projectsCachePath);

    store.ingestStatus({ id: 's-main', cwd: '/repo/main' });
    store.ingestStatus({ id: 's-wt', cwd: '/repo/wt' });
    store.applyGitProbeResults(
      new Map([
        [
          '/repo/main',
          {
            kind: 'git',
            cwd: '/repo/main',
            isGitRepo: true,
            repoRoot: '/repo/main',
            worktreeRoot: '/repo/main',
            branch: 'main',
            isWorktree: false,
            dirtyFiles: ['src/shared.ts'],
            worktrees: [],
          },
        ],
        [
          '/repo/wt',
          {
            kind: 'git',
            cwd: '/repo/wt',
            isGitRepo: true,
            repoRoot: '/repo/main',
            worktreeRoot: '/repo/wt',
            branch: 'feat/wt',
            isWorktree: true,
            dirtyFiles: ['src/shared.ts'],
            worktrees: [],
          },
        ],
      ]),
    );
    expect(store.getSession('s-main')?.conflictWithSessionIds).toEqual([
      's-wt',
    ]);
    expect(store.getSession('s-wt')?.conflictWithSessionIds).toEqual([
      's-main',
    ]);

    // Heartbeats sending worktree path or trailing-slash cwd do not clobber.
    events.length = 0;
    advanceTime(1_000);
    const hb1 = store.ingestStatus({
      id: 's-wt',
      cwd: '/repo/wt',
      repoRoot: '/repo/wt',
      status: 'running',
    });
    expect(hb1.repoRoot).toBe('/repo/main');
    expect(hb1.conflictWithSessionIds).toEqual(['s-main']);
    expect(events.filter((e) => e.type === 'SESSION_UPSERT')).toHaveLength(1);

    const hb2 = store.ingestStatus({
      id: 's-wt',
      cwd: '/repo/wt/',
      repoRoot: '/repo/wt',
    });
    expect(hb2.repoRoot).toBe('/repo/main');
    expect(hb2.conflictWithSessionIds).toEqual(['s-main']);
    expect(store.getSession('s-main')?.conflictWithSessionIds).toEqual([
      's-wt',
    ]);

    // No-op probe (repoRoot already matches) still marks cwd as probed.
    store.ingestStatus({
      id: 's-noop',
      cwd: '/tmp/repo',
      repoRoot: '/private/tmp/repo',
    });
    const noopChanged = store.applyGitProbeResults(
      new Map([
        [
          path.resolve('/tmp/repo'),
          {
            kind: 'git',
            cwd: '/private/tmp/repo',
            isGitRepo: true,
            repoRoot: '/private/tmp/repo',
            worktreeRoot: '/private/tmp/repo',
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
      ]),
    );
    expect(noopChanged).toEqual([]);
    const afterNoopHb = store.ingestStatus({
      id: 's-noop',
      cwd: '/tmp/repo',
      repoRoot: '/tmp/repo',
    });
    expect(afterNoopHb.repoRoot).toBe('/private/tmp/repo');

    // Transient 'error' probe preserves probed protection.
    store.applyGitProbeResults(
      new Map([
        [
          '/repo/wt',
          {
            kind: 'error',
            cwd: '/repo/wt',
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
            error: 'timeout',
          },
        ],
      ]),
    );
    expect(
      store.ingestStatus({
        id: 's-wt',
        cwd: '/repo/wt',
        repoRoot: '/repo/wt',
      }).repoRoot,
    ).toBe('/repo/main');

    // 'not_git' clears repoRoot and preserves probed protection on same cwd.
    store.applyGitProbeResults(
      new Map([
        [
          '/repo/wt',
          {
            kind: 'not_git',
            cwd: '/repo/wt',
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
      ]),
    );
    const afterNotGitHb = store.ingestStatus({
      id: 's-wt',
      cwd: '/repo/wt',
      repoRoot: '/repo/custom',
    });
    expect(afterNotGitHb.repoRoot).toBeUndefined();
    expect('repoRoot' in afterNotGitHb).toBe(false);

    // Changing cwd invalidates probed protection and accepts new repoRoot.
    expect(
      store.ingestStatus({
        id: 's-main',
        cwd: '/repo/other',
        repoRoot: '/repo/other',
      }).repoRoot,
    ).toBe('/repo/other');

    // Re-hydrate preserves probedGitCwds for persisted Git sessions.
    store.hydrate(projectsCachePath);
    expect(db.listSessions().length).toBeGreaterThan(0);
    expect(
      store.ingestStatus({
        id: 's-noop',
        cwd: '/tmp/repo',
        repoRoot: '/tmp/repo',
      }).repoRoot,
    ).toBe('/private/tmp/repo');
  });

  it('prevents non-git and invalid_cwd repoRoot oscillation and handles transitions', () => {
    const { store, db, events, projectsCachePath, advanceTime } =
      createStore(1_000);
    store.hydrate(projectsCachePath);

    // 1. Non-Git oscillation prevention.
    store.ingestStatus({
      id: 's-plain',
      cwd: '/workspace/plain',
      repoRoot: '/workspace/plain',
      status: 'running',
    });
    const cleared = store.applyGitProbeResults(
      new Map([
        [
          '/workspace/plain',
          {
            kind: 'not_git',
            cwd: '/workspace/plain',
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
      ]),
    );
    expect(cleared).toHaveLength(1);
    expect(cleared[0]?.repoRoot).toBeUndefined();
    expect('repoRoot' in (cleared[0] ?? {})).toBe(false);

    // Peer sharing same bogus repoRoot should not have conflicts recomputed.
    const upsertSpy = vi.spyOn(db, 'upsertSession');
    const txSpy = vi.spyOn(db, 'runInTransaction');

    advanceTime(1_000);
    const hb1 = store.ingestStatus({
      id: 's-plain',
      cwd: '/workspace/plain',
      repoRoot: '/workspace/plain',
      status: 'running',
    });
    expect(hb1.repoRoot).toBeUndefined();
    expect('repoRoot' in hb1).toBe(false);
    expect(txSpy).not.toHaveBeenCalled();

    advanceTime(1_000);
    const hb2 = store.ingestStatus({
      id: 's-plain',
      cwd: '/workspace/plain/',
      repoRoot: '/workspace/plain',
      status: 'running',
    });
    expect(hb2.repoRoot).toBeUndefined();
    expect('repoRoot' in hb2).toBe(false);
    expect(
      db.listSessions().find((s) => s.id === 's-plain')?.repoRoot,
    ).toBeUndefined();

    // Next not_git probe is a pure no-op with 0 DB writes or WS events.
    events.length = 0;
    upsertSpy.mockClear();
    txSpy.mockClear();
    const secondProbe = store.applyGitProbeResults(
      new Map([
        [
          '/workspace/plain',
          {
            kind: 'not_git',
            cwd: '/workspace/plain',
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
      ]),
    );
    expect(secondProbe).toEqual([]);
    expect(events).toEqual([]);
    expect(upsertSpy).not.toHaveBeenCalled();
    expect(txSpy).not.toHaveBeenCalled();

    // Transient error probe preserves not_git protection.
    store.applyGitProbeResults(
      new Map([
        [
          '/workspace/plain',
          {
            kind: 'error',
            cwd: '/workspace/plain',
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
            error: 'timeout',
          },
        ],
      ]),
    );
    expect(
      store.ingestStatus({
        id: 's-plain',
        cwd: '/workspace/plain',
        repoRoot: '/workspace/plain',
      }).repoRoot,
    ).toBeUndefined();

    // 2. No-op not_git probe (ingested without repoRoot) still protects.
    store.ingestStatus({
      id: 's-no-reporoot',
      cwd: '/workspace/empty',
      status: 'running',
    });
    const emptyProbe = store.applyGitProbeResults(
      new Map([
        [
          '/workspace/empty',
          {
            kind: 'not_git',
            cwd: '/workspace/empty',
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
      ]),
    );
    expect(emptyProbe).toEqual([]);
    expect(
      store.ingestStatus({
        id: 's-no-reporoot',
        cwd: '/workspace/empty',
        repoRoot: '/workspace/empty',
      }).repoRoot,
    ).toBeUndefined();

    // 3. invalid_cwd oscillation prevention.
    store.ingestStatus({
      id: 's-missing',
      cwd: '/workspace/missing',
      repoRoot: '/workspace/missing',
      branch: 'main',
    });
    const invalidChanged = store.applyGitProbeResults(
      new Map([
        [
          '/workspace/missing',
          {
            kind: 'invalid_cwd',
            cwd: '/workspace/missing',
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
      ]),
    );
    expect(invalidChanged).toHaveLength(1);
    expect(invalidChanged[0]?.repoRoot).toBeUndefined();
    expect(invalidChanged[0]?.branch).toBeUndefined();
    expect(
      store.ingestStatus({
        id: 's-missing',
        cwd: '/workspace/missing',
        repoRoot: '/workspace/missing',
      }).repoRoot,
    ).toBeUndefined();
    events.length = 0;
    expect(
      store.applyGitProbeResults(
        new Map([
          [
            '/workspace/missing',
            {
              kind: 'invalid_cwd',
              cwd: '/workspace/missing',
              isGitRepo: false,
              isWorktree: false,
              dirtyFiles: [],
              worktrees: [],
            },
          ],
        ]),
      ),
    ).toEqual([]);
    expect(events).toEqual([]);

    // 4. Same-cwd not_git -> git transition updates metadata and keeps guard.
    const promoted = store.applyGitProbeResults(
      new Map([
        [
          '/workspace/plain',
          {
            kind: 'git',
            cwd: '/workspace/plain',
            isGitRepo: true,
            repoRoot: '/workspace/plain-canonical',
            worktreeRoot: '/workspace/plain-canonical',
            branch: 'main',
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
      ]),
    );
    expect(promoted).toHaveLength(1);
    expect(promoted[0]?.repoRoot).toBe('/workspace/plain-canonical');
    expect(promoted[0]?.branch).toBe('main');
    expect(
      store.ingestStatus({
        id: 's-plain',
        cwd: '/workspace/plain',
        repoRoot: '/workspace/other-root',
      }).repoRoot,
    ).toBe('/workspace/plain-canonical');
  });

  it('guards stale projects.json fallback and resets on archive/cwd change', () => {
    const cachePath = createTempProjectsCache([
      {
        path: '/workspace/plain',
        name: 'Plain Dir',
        repoRoot: '/workspace/plain',
        branch: 'main',
      },
    ]);
    const { store, db, advanceTime } = createStore(1_000);
    store.hydrate(cachePath);

    store.ingestStatus({
      id: 's-plain',
      cwd: '/workspace/plain',
      status: 'running',
      currentAction: 'Editing',
    });
    expect(store.getSession('s-plain')?.repoRoot).toBe('/workspace/plain');
    expect(store.getSession('s-plain')?.branch).toBe('main');

    store.applyGitProbeResults(
      new Map([
        [
          '/workspace/plain',
          {
            kind: 'not_git',
            cwd: '/workspace/plain',
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
      ]),
    );
    const activityBefore = db.listActivity('s-plain').length;

    // Heartbeat without branch does not resurrect projects.json fields.
    advanceTime(1_000);
    const hb = store.ingestStatus({
      id: 's-plain',
      cwd: '/workspace/plain',
      status: 'running',
      currentAction: 'Editing',
    });
    expect(hb.repoRoot).toBeUndefined();
    expect(hb.branch).toBeUndefined();
    expect(db.listActivity('s-plain')).toHaveLength(activityBefore);

    // Explicit normalized.branch still updates branch.
    advanceTime(1_000);
    const withBranch = store.ingestStatus({
      id: 's-plain',
      cwd: '/workspace/plain',
      branch: 'custom',
    });
    expect(withBranch.branch).toBe('custom');
    expect(withBranch.repoRoot).toBeUndefined();

    // archiveSession() clears probedGitCwds so unarchiving accepts repoRoot.
    store.ingestStatus({
      id: 's-arch1',
      cwd: '/repo/wt',
      status: 'running',
    });
    store.applyGitProbeResults(
      new Map([
        [
          '/repo/wt',
          {
            kind: 'git',
            cwd: '/repo/wt',
            isGitRepo: true,
            repoRoot: '/repo/main',
            worktreeRoot: '/repo/wt',
            isWorktree: true,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
      ]),
    );
    store.archiveSession('s-arch1');
    expect(
      store.ingestStatus({
        id: 's-arch1',
        cwd: '/repo/wt',
        status: 'running',
        repoRoot: '/repo/wt-override',
      }).repoRoot,
    ).toBe('/repo/wt-override');

    // ingestStatus({ status: 'archived' }) keeps probed repoRoot on snapshot,
    // then clears protection for future unarchive.
    store.ingestStatus({
      id: 's-arch2',
      cwd: '/repo/wt2',
      status: 'running',
    });
    store.applyGitProbeResults(
      new Map([
        [
          '/repo/wt2',
          {
            kind: 'git',
            cwd: '/repo/wt2',
            isGitRepo: true,
            repoRoot: '/repo/main2',
            worktreeRoot: '/repo/wt2',
            isWorktree: true,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
      ]),
    );
    const archivedViaIngest = store.ingestStatus({
      id: 's-arch2',
      cwd: '/repo/wt2',
      status: 'archived',
      repoRoot: '/repo/wt2',
    });
    expect(archivedViaIngest.repoRoot).toBe('/repo/main2');
    expect(
      store.ingestStatus({
        id: 's-arch2',
        cwd: '/repo/wt2',
        status: 'running',
        repoRoot: '/repo/wt2-unarchived',
      }).repoRoot,
    ).toBe('/repo/wt2-unarchived');
  });

  it('seeds probedGitCwds in hydrate() only for active sessions with persisted Git metadata', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-hydrate-'));
    ctx.tempDirs.push(dir);
    const dbPath = path.join(dir, 'daemon.db');
    const cachePath = createTempProjectsCache([
      {
        path: '/workspace/cached-only',
        name: 'Cached Only',
        repoRoot: '/workspace/cached-only',
        branch: 'main',
      },
    ]);

    const db1 = new DaemonDatabase(dbPath);
    ctx.dbs.push(db1);
    const store1 = new DaemonStore({ db: db1, now: () => 1_000 });
    store1.hydrate(path.join(dir, 'missing-projects.json'));

    store1.ingestStatus({
      id: 's-main',
      cwd: '/repo/main',
      status: 'running',
    });
    store1.ingestStatus({
      id: 's-wt',
      cwd: '/repo/wt',
      status: 'running',
    });
    store1.ingestStatus({
      id: 's-symlink',
      cwd: '/tmp/repo',
      status: 'running',
    });
    store1.ingestStatus({
      id: 's-archived',
      cwd: '/repo/archived-wt',
      status: 'running',
    });
    store1.applyGitProbeResults(
      new Map([
        [
          '/repo/main',
          {
            kind: 'git',
            cwd: '/repo/main',
            isGitRepo: true,
            repoRoot: '/repo/main',
            worktreeRoot: '/repo/main',
            isWorktree: false,
            dirtyFiles: ['src/shared.ts'],
            worktrees: [],
          },
        ],
        [
          '/repo/wt',
          {
            kind: 'git',
            cwd: '/repo/wt',
            isGitRepo: true,
            repoRoot: '/repo/main',
            worktreeRoot: '/repo/wt',
            isWorktree: true,
            dirtyFiles: ['src/shared.ts'],
            worktrees: [],
          },
        ],
        [
          '/tmp/repo',
          {
            kind: 'git',
            cwd: '/private/tmp/repo',
            isGitRepo: true,
            repoRoot: '/private/tmp/repo',
            worktreeRoot: '/private/tmp/repo',
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
        [
          '/repo/archived-wt',
          {
            kind: 'git',
            cwd: '/repo/archived-wt',
            isGitRepo: true,
            repoRoot: '/repo/main',
            worktreeRoot: '/repo/archived-wt',
            isWorktree: true,
            dirtyFiles: [],
            worktrees: [],
          },
        ],
      ]),
    );
    store1.archiveSession('s-archived');

    // Persist a session with no repoRoot/isWorktree in SQLite.
    store1.ingestStatus({
      id: 's-cached-only',
      cwd: '/workspace/cached-only',
      status: 'running',
    });
    db1.close();

    // Hydrate into a fresh store before any Git probe runs.
    const db2 = new DaemonDatabase(dbPath);
    ctx.dbs.push(db2);
    const store2 = new DaemonStore({ db: db2, now: () => 2_000 });
    store2.hydrate(cachePath);

    // Active linked worktree keeps repoRoot and conflicts on early heartbeat.
    const wtHb = store2.ingestStatus({
      id: 's-wt',
      cwd: '/repo/wt',
      repoRoot: '/repo/wt',
      status: 'running',
    });
    expect(wtHb.repoRoot).toBe('/repo/main');
    expect(wtHb.conflictWithSessionIds).toEqual(['s-main']);

    // Active non-worktree session with persisted repoRoot keeps symlink root.
    const symlinkHb = store2.ingestStatus({
      id: 's-symlink',
      cwd: '/tmp/repo',
      repoRoot: '/tmp/repo',
      status: 'running',
    });
    expect(symlinkHb.repoRoot).toBe('/private/tmp/repo');

    // Archived session is NOT seeded; unarchiving accepts new repoRoot.
    const unarchivedHb = store2.ingestStatus({
      id: 's-archived',
      cwd: '/repo/archived-wt',
      repoRoot: '/repo/archived-override',
      status: 'running',
    });
    expect(unarchivedHb.repoRoot).toBe('/repo/archived-override');

    // projects.json-only enrichment does NOT falsely seed probedGitCwds.
    expect(store2.getSession('s-cached-only')?.repoRoot).toBe(
      '/workspace/cached-only',
    );
    const cachedHb = store2.ingestStatus({
      id: 's-cached-only',
      cwd: '/workspace/cached-only',
      repoRoot: '/workspace/explicit-root',
      status: 'running',
    });
    expect(cachedHb.repoRoot).toBe('/workspace/explicit-root');
  });

  it('keeps blocked status on non-terminal heartbeats while a pending approval exists', () => {
    const { store, db, advanceTime } = createStore(1_000);
    store.hydrate(path.join(os.tmpdir(), 'missing-projects-blocked.json'));

    store.ingestStatus({
      id: 's1',
      cwd: '/repo/app',
      status: 'running',
      dirtyFiles: ['a.ts'],
    });
    store.ingestStatus({
      id: 's2',
      cwd: '/repo/app',
      status: 'running',
      dirtyFiles: ['a.ts'],
    });
    expect(store.getSession('s2')?.conflictWithSessionIds).toEqual(['s1']);

    store.createPendingApproval({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      sessionId: 's1',
      cwd: '/repo/app',
      toolName: 'run_command',
      toolInput: { command: 'pnpm test' },
    });

    const beforeCount = db.listActivity('s1').length;

    advanceTime(1_000);
    const runningHb = store.ingestStatus({
      id: 's1',
      cwd: '/repo/app',
      status: 'running',
      contextUsagePct: 42,
    });
    expect(runningHb.status).toBe('blocked');
    expect(runningHb.contextUsagePct).toBe(42);

    advanceTime(1_000);
    const idleHb = store.ingestStatus({
      id: 's1',
      cwd: '/repo/app',
      status: 'idle',
      contextUsagePct: 45,
    });
    expect(idleHb.status).toBe('blocked');
    expect(idleHb.contextUsagePct).toBe(45);
    expect(db.listActivity('s1')).toHaveLength(beforeCount);

    // Watchdog does not downgrade blocked session s1 to idle.
    advanceTime(DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS + 1_000);
    const downgraded = store.downgradeStaleRunningSessions(
      DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS,
    );
    expect(downgraded.map((s) => s.id)).not.toContain('s1');
    expect(store.getSession('s1')?.status).toBe('blocked');

    // Resolving approval transitions to running and updates currentAction.
    const resolved = store.resolveApproval(
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      { status: 'approved' },
    );
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.session?.status).toBe('running');
      expect(resolved.session?.currentAction).toBe(
        'Approval approved: run_command',
      );
    }

    // Explicit terminal statuses ARE allowed even with a pending approval.
    for (const [idx, terminalStatus] of (
      ['done', 'error', 'archived'] as const
    ).entries()) {
      const approvalId = `bbbbbbbb-bbbb-4bbb-8bbb-00000000000${String(idx)}`;
      store.createPendingApproval({
        id: approvalId,
        sessionId: 's1',
        cwd: '/repo/app',
        toolName: 'run_command',
        toolInput: {},
      });
      const transitioned = store.ingestStatus({
        id: 's1',
        cwd: '/repo/app',
        status: terminalStatus,
      });
      expect(transitioned.status).toBe(terminalStatus);
      if (terminalStatus === 'archived') {
        expect(transitioned.conflictWithSessionIds).toEqual([]);
        expect(store.getSession('s2')?.conflictWithSessionIds).toEqual([]);
      }
      store.resolveApproval(approvalId, { status: 'rejected' });
    }

    // Manually blocked session without pending approval CAN transition to
    // running.
    store.ingestStatus({ id: 's-manual', cwd: '/repo/app', status: 'blocked' });
    expect(
      store.ingestStatus({
        id: 's-manual',
        cwd: '/repo/app',
        status: 'running',
      }).status,
    ).toBe('running');
  });

  it('recomputes conflicts and triggers onSessionCwdChange in createPendingApproval()', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-approval-'));
    ctx.tempDirs.push(dir);
    const db = new DaemonDatabase(path.join(dir, 'daemon.db'));
    ctx.dbs.push(db);
    const events: WsEvent[] = [];
    const cwdChanges: string[] = [];
    let currentNow = 2_000;

    const store = new DaemonStore({
      db,
      now: () => currentNow,
      onEvent: (event) => {
        events.push(event);
      },
      onSessionCwdChange: (session) => {
        cwdChanges.push(session.id);
      },
    });
    store.hydrate(path.join(dir, 'missing-projects.json'));

    // Brand-new session via createPendingApproval triggers onSessionCwdChange.
    store.createPendingApproval({
      id: 'cccccccc-cccc-4ccc-8ccc-000000000001',
      sessionId: 's-new',
      cwd: '/repo/app',
      toolName: 'run_command',
      toolInput: {},
    });
    expect(cwdChanges).toEqual(['s-new']);

    // Already-active session does not trigger onSessionCwdChange.
    currentNow += 1_000;
    store.createPendingApproval({
      id: 'cccccccc-cccc-4ccc-8ccc-000000000002',
      sessionId: 's-new',
      cwd: '/repo/app',
      toolName: 'write_file',
      toolInput: {},
    });
    expect(cwdChanges).toEqual(['s-new']);

    // Conflicting sessions: archive s2, then unarchive via
    // createPendingApproval.
    store.ingestStatus({
      id: 's1',
      cwd: '/repo/app',
      dirtyFiles: ['src/shared.ts'],
    });
    store.ingestStatus({
      id: 's2',
      cwd: '/repo/app',
      dirtyFiles: ['src/shared.ts'],
    });
    expect(store.getSession('s1')?.conflictWithSessionIds).toEqual(['s2']);
    expect(store.getSession('s2')?.conflictWithSessionIds).toEqual(['s1']);

    cwdChanges.length = 0;
    events.length = 0;
    store.archiveSession('s2');
    expect(store.getSession('s1')?.conflictWithSessionIds).toEqual([]);
    expect(store.getSession('s2')?.conflictWithSessionIds).toEqual([]);

    events.length = 0;
    currentNow += 1_000;
    const unarchived = store.createPendingApproval({
      id: 'cccccccc-cccc-4ccc-8ccc-000000000003',
      sessionId: 's2',
      cwd: '/repo/app',
      toolName: 'run_command',
      toolInput: {},
    });
    expect(unarchived.session.status).toBe('blocked');
    expect(unarchived.session.conflictWithSessionIds).toEqual(['s1']);
    expect(store.getSession('s1')?.conflictWithSessionIds).toEqual(['s2']);
    expect(cwdChanges).toEqual(['s2']);

    const upsertIds = events
      .filter((e) => e.type === 'SESSION_UPSERT')
      .map((e) => e.payload.id);
    expect(upsertIds).toEqual(['s2', 's1']);
    expect(events.some((e) => e.type === 'APPROVAL_CREATED')).toBe(true);

    const persistedSessions = new Map(db.listSessions().map((s) => [s.id, s]));
    expect(persistedSessions.get('s2')?.conflictWithSessionIds).toEqual(['s1']);
    expect(persistedSessions.get('s1')?.conflictWithSessionIds).toEqual(['s2']);
  });

  it('does not resurrect legacy padded pending approvals across repeated restarts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-legacy-'));
    ctx.tempDirs.push(dir);
    const dbPath = path.join(dir, 'daemon.db');
    const projectsCachePath = path.join(dir, 'missing-projects.json');

    const initDb = new DaemonDatabase(dbPath);
    initDb.upsertSession({
      id: 'sess-legacy',
      title: 'Legacy Session',
      cwd: '/workspace/legacy',
      isWorktree: false,
      status: 'blocked',
      currentAction: 'Waiting for approval: run_command',
      contextUsagePct: 10,
      dirtyFiles: [],
      conflictWithSessionIds: [],
      updatedAt: 1_000,
    });
    initDb.upsertSession({
      id: 'sess-dup',
      title: 'Duplicate Session',
      cwd: '/workspace/legacy',
      isWorktree: false,
      status: 'running',
      currentAction: 'Approval approved: read_file',
      contextUsagePct: 10,
      dirtyFiles: [],
      conflictWithSessionIds: [],
      updatedAt: 2_000,
    });
    initDb.close();

    const orphanUuid = '88888888-8888-4888-8888-888888888888';
    const dupUuid = '99999999-9999-4999-8999-999999999999';

    const rawDb = new Database(dbPath);
    const insertRaw = rawDb.prepare(`
      INSERT INTO approvals (
        id, session_id, cwd, tool_name, tool_input, status, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertRaw.run(
      `  ${orphanUuid}  `,
      '  sess-legacy  ',
      '/workspace/legacy',
      'run_command',
      '{}',
      'pending',
      null,
      1_500,
    );
    insertRaw.run(
      ` ${dupUuid} `,
      ' sess-dup ',
      '/workspace/legacy',
      'read_file',
      '{}',
      'pending',
      null,
      2_500,
    );
    insertRaw.run(
      dupUuid,
      'sess-dup',
      '/workspace/legacy',
      'read_file',
      '{}',
      'approved',
      null,
      2_500,
    );
    rawDb.close();

    // Restart 1: hydrate normalizes legacy rows, expireOrphanedApprovals
    // expires the single orphaned pending approval, and dup stays approved.
    const db1 = new DaemonDatabase(dbPath);
    ctx.dbs.push(db1);
    const store1 = new DaemonStore({ db: db1, now: () => 5_000 });
    store1.hydrate(projectsCachePath);

    expect(store1.getApproval(orphanUuid)?.status).toBe('pending');
    expect(store1.getApproval(dupUuid)?.status).toBe('approved');

    const queue1 = new ApprovalQueue({ store: store1 });
    expect(queue1.expireOrphanedApprovals('Daemon restarted')).toBe(1);
    expect(store1.getApproval(orphanUuid)?.status).toBe('timeout');
    expect(store1.getSession('sess-legacy')?.status).toBe('running');
    db1.close();

    // Restart 2: legacy padded pending row must not resurface.
    const db2 = new DaemonDatabase(dbPath);
    ctx.dbs.push(db2);
    const store2 = new DaemonStore({ db: db2, now: () => 6_000 });
    store2.hydrate(projectsCachePath);

    const queue2 = new ApprovalQueue({ store: store2 });
    expect(queue2.expireOrphanedApprovals('Daemon restarted')).toBe(0);
    expect(store2.getApproval(orphanUuid)?.status).toBe('timeout');
    expect(store2.getApproval(dupUuid)?.status).toBe('approved');
    db2.close();

    const inspectDb = new Database(dbPath, { readonly: true });
    const rows = inspectDb
      .prepare('SELECT id, session_id, status FROM approvals ORDER BY id ASC')
      .all() as Array<{ id: string; session_id: string; status: string }>;
    inspectDb.close();
    expect(rows).toEqual([
      { id: orphanUuid, session_id: 'sess-legacy', status: 'timeout' },
      { id: dupUuid, session_id: 'sess-dup', status: 'approved' },
    ]);
  });

  it('caps resolved approvals in SQLite and store while keeping pending approvals', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-cap-'));
    ctx.tempDirs.push(dir);
    const db = new DaemonDatabase(path.join(dir, 'daemon.db'), {
      maxResolvedApprovals: 2,
    });
    ctx.dbs.push(db);
    let currentNow = 1_000;
    const store = new DaemonStore({
      db,
      now: () => currentNow,
    });
    store.hydrate(path.join(dir, 'missing-projects.json'));

    const pendingOld = 'dddddddd-dddd-4ddd-8ddd-000000000001';
    store.createPendingApproval({
      id: pendingOld,
      sessionId: 's-keep',
      cwd: '/repo/app',
      toolName: 'run_command',
      toolInput: { cmd: 'keep' },
    });

    const resolvedIds = [
      'dddddddd-dddd-4ddd-8ddd-000000000002',
      'dddddddd-dddd-4ddd-8ddd-000000000003',
      'dddddddd-dddd-4ddd-8ddd-000000000004',
      'dddddddd-dddd-4ddd-8ddd-000000000005',
    ];
    for (const [idx, id] of resolvedIds.entries()) {
      currentNow += 1_000;
      store.createPendingApproval({
        id,
        sessionId: 's-rot',
        cwd: '/repo/app',
        toolName: 'write_file',
        toolInput: { idx },
      });
      currentNow += 100;
      store.resolveApproval(id, { status: 'approved' });
    }

    const snapshotIds = store.getSnapshot().approvals.map((a) => a.id);
    const dbIds = db.listApprovals().map((a) => a.id);
    const expectedIds = [resolvedIds[3], resolvedIds[2], pendingOld];
    expect(snapshotIds).toEqual(expectedIds);
    expect(dbIds).toEqual(expectedIds);
    expect(store.getApproval(resolvedIds[0] ?? '')).toBeUndefined();
    expect(store.getApproval(resolvedIds[1] ?? '')).toBeUndefined();
    expect(store.getApproval(pendingOld)?.status).toBe('pending');
    expect(store.hasPendingApproval('s-keep')).toBe(true);
    expect(store.hasPendingApproval('s-rot')).toBe(false);
  });

  it('handles self-eviction when resolving an old pending approval beyond cap', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-self-evict-'));
    ctx.tempDirs.push(dir);
    const db = new DaemonDatabase(path.join(dir, 'daemon.db'), {
      maxResolvedApprovals: 2,
    });
    ctx.dbs.push(db);
    const events: WsEvent[] = [];
    let currentNow = 1_000;
    const store = new DaemonStore({
      db,
      now: () => currentNow,
      onEvent: (event) => {
        events.push(event);
      },
    });
    store.hydrate(path.join(dir, 'missing-projects.json'));

    const oldPendingId = 'eeeeeeee-eeee-4eee-8eee-000000000001';
    store.createPendingApproval({
      id: oldPendingId,
      sessionId: 's-old',
      cwd: '/repo/app',
      toolName: 'run_command',
      toolInput: { cmd: 'old' },
    });

    const newerIds = [
      'eeeeeeee-eeee-4eee-8eee-000000000002',
      'eeeeeeee-eeee-4eee-8eee-000000000003',
    ];
    for (const id of newerIds) {
      currentNow += 1_000;
      store.createPendingApproval({
        id,
        sessionId: 's-new',
        cwd: '/repo/app',
        toolName: 'run_command',
        toolInput: {},
      });
      currentNow += 100;
      store.resolveApproval(id, { status: 'approved' });
    }

    events.length = 0;
    currentNow += 1_000;
    const result = store.resolveApproval(oldPendingId, {
      status: 'rejected',
      reason: 'Too late',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.approval.status).toBe('rejected');
      expect(result.approval.reason).toBe('Too late');
      expect(result.session?.status).toBe('running');
    }
    expect(
      events.some(
        (e) => e.type === 'APPROVAL_RESOLVED' && e.payload.id === oldPendingId,
      ),
    ).toBe(true);
    // Evicted from both memory and SQLite because 2 newer resolved rows exist.
    expect(store.getApproval(oldPendingId)).toBeUndefined();
    expect(store.hasPendingApproval('s-old')).toBe(false);
    expect(store.getPendingApprovals('s-old')).toEqual([]);
    expect(store.getSnapshot().approvals.map((a) => a.id)).toEqual([
      newerIds[1],
      newerIds[0],
    ]);
    expect(db.listApprovals().map((a) => a.id)).toEqual([
      newerIds[1],
      newerIds[0],
    ]);
  });

  it('prunes pre-existing excess resolved approvals and rebuilds pending index on hydrate()', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-hydrate-'));
    ctx.tempDirs.push(dir);
    const dbPath = path.join(dir, 'daemon.db');
    const wideDb = new DaemonDatabase(dbPath, { maxResolvedApprovals: 10 });

    const r1 = 'ffffffff-ffff-4fff-8fff-000000000001';
    const r2 = 'ffffffff-ffff-4fff-8fff-000000000002';
    const r3 = 'ffffffff-ffff-4fff-8fff-000000000003';
    const p1 = 'ffffffff-ffff-4fff-8fff-000000000004';

    wideDb.upsertApproval({
      id: r1,
      sessionId: 's1',
      cwd: '/repo/app',
      toolName: 'run_command',
      toolInput: {},
      status: 'approved',
      createdAt: 1_000,
    });
    wideDb.upsertApproval({
      id: r2,
      sessionId: 's1',
      cwd: '/repo/app',
      toolName: 'run_command',
      toolInput: {},
      status: 'rejected',
      createdAt: 2_000,
    });
    wideDb.upsertApproval({
      id: r3,
      sessionId: 's1',
      cwd: '/repo/app',
      toolName: 'run_command',
      toolInput: {},
      status: 'timeout',
      createdAt: 3_000,
    });
    wideDb.upsertApproval({
      id: p1,
      sessionId: 's1',
      cwd: '/repo/app',
      toolName: 'write_file',
      toolInput: {},
      status: 'pending',
      createdAt: 500,
    });
    wideDb.close();

    const cappedDb = new DaemonDatabase(dbPath, { maxResolvedApprovals: 1 });
    ctx.dbs.push(cappedDb);
    const store = new DaemonStore({ db: cappedDb });
    const cachePath = path.join(dir, 'missing-projects.json');

    const txSpy = vi.spyOn(cappedDb, 'runInTransaction');
    store.hydrate(cachePath);
    expect(txSpy).not.toHaveBeenCalled();

    expect(cappedDb.listApprovals().map((a) => a.id)).toEqual([r3, p1]);
    expect(store.getSnapshot().approvals.map((a) => a.id)).toEqual([r3, p1]);
    expect(store.hasPendingApproval('s1')).toBe(true);
    expect(store.getPendingApprovals('s1').map((a) => a.id)).toEqual([p1]);

    // Re-hydrating clears and rebuilds index cleanly without stale entries.
    store.hydrate(cachePath);
    expect(store.hasPendingApproval('s1')).toBe(true);
    expect(store.getPendingApprovals().map((a) => a.id)).toEqual([p1]);
  });

  it('maintains pendingApprovalsBySession across multi-pending, resolve, seedMockData, and invalid IDs', () => {
    const { store, projectsCachePath, advanceTime } = createStore(100_000);
    store.hydrate(projectsCachePath);

    const a1 = '12121212-1212-4121-8121-000000000001';
    const a2 = '12121212-1212-4121-8121-000000000002';
    const b1 = '12121212-1212-4121-8121-000000000003';

    store.createPendingApproval({
      id: a1,
      sessionId: 's-multi',
      cwd: '/repo/app',
      toolName: 'first_tool',
      toolInput: {},
    });
    advanceTime(500);
    store.createPendingApproval({
      id: a2,
      sessionId: 's-multi',
      cwd: '/repo/app',
      toolName: 'second_tool',
      toolInput: {},
    });
    advanceTime(500);
    store.createPendingApproval({
      id: b1,
      sessionId: 's-other',
      cwd: '/repo/app',
      toolName: 'other_tool',
      toolInput: {},
    });

    expect(store.hasPendingApproval('  s-multi  ')).toBe(true);
    expect(store.hasPendingApproval('   ')).toBe(false);
    expect(store.getPendingApprovals('   ')).toEqual([]);
    expect(store.getPendingApprovals('missing')).toEqual([]);
    expect(store.getPendingApprovals('  s-multi  ').map((a) => a.id)).toEqual([
      a2,
      a1,
    ]);
    expect(store.getPendingApprovals().map((a) => a.id)).toEqual([b1, a2, a1]);

    // Resolving a1 keeps s-multi blocked on remaining oldest pending (a2).
    const firstResolve = store.resolveApproval(a1, { status: 'approved' });
    expect(firstResolve.ok).toBe(true);
    if (firstResolve.ok) {
      expect(firstResolve.session?.status).toBe('blocked');
      expect(firstResolve.session?.currentAction).toBe(
        'Waiting for approval: second_tool',
      );
    }
    expect(store.hasPendingApproval('s-multi')).toBe(true);
    expect(store.getPendingApprovals('s-multi').map((a) => a.id)).toEqual([a2]);

    // Resolving a2 unblocks s-multi and removes its empty set from the index.
    const secondResolve = store.resolveApproval(a2, { status: 'rejected' });
    expect(secondResolve.ok).toBe(true);
    if (secondResolve.ok) {
      expect(secondResolve.session?.status).toBe('running');
    }
    expect(store.hasPendingApproval('s-multi')).toBe(false);
    expect(store.getPendingApprovals('s-multi')).toEqual([]);
    expect(store.getPendingApprovals().map((a) => a.id)).toEqual([b1]);

    // seedMockData -> resolve -> re-seed transitions mock back to pending.
    const seeded = store.seedMockData();
    const mockId = seeded.approvals[0]?.id ?? '';
    expect(store.hasPendingApproval('mock-session-billing')).toBe(true);
    store.resolveApproval(mockId, { status: 'approved' });
    expect(store.hasPendingApproval('mock-session-billing')).toBe(false);
    store.seedMockData();
    expect(store.hasPendingApproval('mock-session-billing')).toBe(true);
    expect(
      store.getPendingApprovals('mock-session-billing').map((a) => a.id),
    ).toEqual([mockId]);
  });

  it('recordSessionReply updates updatedAt, logs activity, and preserves blocked status', () => {
    const { store, db, events, advanceTime } = createStore(10_000);

    expect(
      store.recordSessionReply('missing', { message: 'hi' }),
    ).toBeUndefined();
    expect(store.recordSessionReply('   ', { message: 'hi' })).toBeUndefined();

    store.createPendingApproval({
      id: '22222222-2222-4222-8222-222222222222',
      sessionId: 'sess-blocked',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: { command: 'ls' },
    });

    events.length = 0;
    advanceTime(500);

    const updated = store.recordSessionReply('sess-blocked', {
      message: 'Please proceed after approval',
      output: 'Queued',
    });
    expect(updated?.status).toBe('blocked');
    expect(updated?.updatedAt).toBe(10_500);
    expect(updated).toBeDefined();
    if (updated) {
      expect(events).toEqual([{ type: 'SESSION_UPSERT', payload: updated }]);
    }

    const activities = db.listActivity('sess-blocked');
    expect(activities[0]?.eventType).toBe('SESSION_REPLY');
  });

  it('createHandoffChildSession links parentSessionId, avoids double prefix, and merges safely', () => {
    const { db, events, advanceTime } = createStore(20_000);
    const cwdChanges: string[] = [];
    const storeWithHook = new DaemonStore({
      db,
      now: () => 25_000,
      onEvent: (event) => {
        events.push(event);
      },
      onSessionCwdChange: (session) => {
        cwdChanges.push(session.id);
      },
    });
    storeWithHook.hydrate(createTempProjectsCache());

    storeWithHook.ingestStatus({
      id: 'parent-1',
      title: 'Auth refactor',
      cwd: '/workspace/repo',
      repoRoot: '/workspace/repo',
      branch: 'feat/auth',
      status: 'idle',
    });

    events.length = 0;
    advanceTime(1_000);

    const child1 = storeWithHook.createHandoffChildSession({
      id: 'child-1',
      parentSessionId: 'parent-1',
      cwd: '/workspace/repo',
      summary: 'Step 1 done',
    });
    expect(child1.title).toBe('Handoff: Auth refactor');
    expect(child1.status).toBe('running');
    expect(child1.parentSessionId).toBe('parent-1');
    expect(child1.repoRoot).toBe('/workspace/repo');
    expect(child1.branch).toBe('feat/auth');
    expect(cwdChanges).toContain('child-1');
    expect(events).toContainEqual({ type: 'SESSION_UPSERT', payload: child1 });

    // Avoids double "Handoff:" prefix when handing off from a handoff child.
    const grandchild = storeWithHook.createHandoffChildSession({
      id: 'child-2',
      parentSessionId: 'child-1',
      cwd: '/workspace/repo',
      summary: 'Step 2 done',
    });
    expect(grandchild.title).toBe('Handoff: Auth refactor');

    // Merges safely when status-reporter already ingested child heartbeat.
    storeWithHook.ingestStatus({
      id: 'child-preexisting',
      title: 'Live Child Title',
      cwd: '/workspace/other',
      status: 'running',
      currentAction: 'Running tests',
    });
    const merged = storeWithHook.createHandoffChildSession({
      id: 'child-preexisting',
      parentSessionId: 'parent-1',
      cwd: '/workspace/other',
      summary: 'Merged summary',
    });
    expect(merged.title).toBe('Live Child Title');
    expect(merged.status).toBe('running');
    expect(merged.currentAction).toBe('Running tests');
    expect(merged.parentSessionId).toBe('parent-1');

    const parentActivities = db.listActivity('parent-1');
    expect(parentActivities[0]?.eventType).toBe('SESSION_HANDOFF');
    const childActivities = db.listActivity('child-1');
    expect(childActivities.map((activity) => activity.eventType)).toContain(
      'SESSION_HANDOFF_CREATED',
    );
  });

  it('applies per-source idle timeouts for statusline, omitted, and lifecycle heartbeats', () => {
    const { store, db, advanceTime } = createStore(1_000);
    store.hydrate(path.join(os.tmpdir(), 'missing-projects-hb.json'));

    store.ingestStatus({
      id: 's-omitted',
      cwd: '/workspace/omitted',
      status: 'running',
    });
    store.ingestStatus({
      id: 's-statusline',
      cwd: '/workspace/statusline',
      status: 'running',
      heartbeatSource: 'statusline',
    });
    store.ingestStatus({
      id: 's-lifecycle',
      cwd: '/workspace/lifecycle',
      status: 'running',
      heartbeatSource: 'lifecycle',
    });

    advanceTime(15_000);
    const first = store.downgradeStaleRunningSessions(15_000, 120_000);
    expect(first.map((s) => s.id).sort()).toEqual([
      's-omitted',
      's-statusline',
    ]);
    expect(store.getSession('s-lifecycle')?.status).toBe('running');
    expect(db.listActivity('s-statusline')[0]?.payload).toEqual({
      idleTimeoutMs: 15_000,
      heartbeatSource: 'statusline',
    });

    advanceTime(104_999);
    expect(store.downgradeStaleRunningSessions(15_000, 120_000)).toEqual([]);

    advanceTime(1);
    const second = store.downgradeStaleRunningSessions(15_000, 120_000);
    expect(second.map((s) => s.id)).toEqual(['s-lifecycle']);
    expect(db.listActivity('s-lifecycle')[0]?.payload).toEqual({
      idleTimeoutMs: 120_000,
      heartbeatSource: 'lifecycle',
    });
  });

  it('reverts lifecycle session to statusline timeout when source switches or heartbeat is omitted', () => {
    const { store, advanceTime } = createStore(1_000);
    store.hydrate(path.join(os.tmpdir(), 'missing-projects-switch.json'));

    store.ingestStatus({
      id: 's-1',
      cwd: '/workspace/s1',
      status: 'running',
      heartbeatSource: 'lifecycle',
    });
    advanceTime(5_000);
    store.ingestStatus({
      id: 's-1',
      cwd: '/workspace/s1',
      status: 'running',
    });

    advanceTime(15_000);
    expect(
      store.downgradeStaleRunningSessions(15_000, 120_000).map((s) => s.id),
    ).toEqual(['s-1']);
  });

  it('ignores out-of-order heartbeat source changes and clamps future timestamps on lifecycle sessions', () => {
    const { store, advanceTime } = createStore(10_000);
    store.hydrate(path.join(os.tmpdir(), 'missing-projects-ooo.json'));

    store.ingestStatus({
      id: 's-ooo',
      cwd: '/workspace/ooo',
      status: 'running',
      heartbeatSource: 'lifecycle',
      updatedAt: 10_000,
    });
    // Older heartbeat with statusline must not overwrite lifecycle source.
    advanceTime(5_000);
    store.ingestStatus({
      id: 's-ooo',
      cwd: '/workspace/ooo',
      status: 'running',
      heartbeatSource: 'statusline',
      updatedAt: 9_000,
    });
    // At t = 25_000 (15s after initial heartbeat), s-ooo stays running.
    advanceTime(10_000);
    expect(store.downgradeStaleRunningSessions(15_000, 120_000)).toEqual([]);

    // Future-skewed client updatedAt on a lifecycle session still expires
    // based on daemon receipt time.
    store.ingestStatus({
      id: 's-future',
      cwd: '/workspace/future',
      status: 'running',
      heartbeatSource: 'lifecycle',
      updatedAt: 999_999_999_999,
    });
    advanceTime(120_000);
    expect(
      store
        .downgradeStaleRunningSessions(15_000, 120_000)
        .map((s) => s.id)
        .sort(),
    ).toEqual(['s-future', 's-ooo']);
  });

  it('preserves lifecycle heartbeatSource across approval round-trip and resets on hydrate', () => {
    const { store, projectsCachePath, advanceTime } = createStore(1_000);
    store.hydrate(projectsCachePath);

    store.ingestStatus({
      id: 's-appr',
      cwd: '/workspace/appr',
      status: 'running',
      heartbeatSource: 'lifecycle',
    });

    const approvalId = '22222222-2222-4222-8222-222222222222';
    store.createPendingApproval({
      id: approvalId,
      sessionId: 's-appr',
      cwd: '/workspace/appr',
      toolName: 'run_command',
      toolInput: { cmd: 'echo hi' },
    });
    advanceTime(10_000);
    store.resolveApproval(approvalId, { status: 'approved' });

    // Still uses lifecycle timeout (120s) after unblocking.
    advanceTime(20_000);
    expect(store.downgradeStaleRunningSessions(15_000, 120_000)).toEqual([]);

    // After restart hydration, persisted running session defaults to
    // statusline timeout (15s).
    store.hydrate(projectsCachePath);
    advanceTime(15_000);
    expect(
      store.downgradeStaleRunningSessions(15_000, 120_000).map((s) => s.id),
    ).toEqual(['s-appr']);
  });
});
