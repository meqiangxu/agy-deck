import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type WsEvent } from '@agy-deck/shared';
import { DaemonDatabase } from './db.js';
import { GitProbeScheduler } from './git-probe-scheduler.js';
import { type GitProbeResult } from './git-prober.js';
import { DaemonStore } from './store.js';

const tempDirs: string[] = [];
const dbs: DaemonDatabase[] = [];

function createTestStore(): {
  store: DaemonStore;
  events: WsEvent[];
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-scheduler-test-'));
  tempDirs.push(dir);
  const db = new DaemonDatabase(path.join(dir, 'daemon.db'));
  dbs.push(db);
  const events: WsEvent[] = [];
  const store = new DaemonStore({
    db,
    now: () => 10_000,
    onEvent: (event) => {
      events.push(event);
    },
  });
  store.hydrate(path.join(dir, 'missing-projects.json'));
  return { store, events };
}

function makeGitResult(
  cwd: string,
  dirtyFiles: string[],
  repoRoot = cwd,
): GitProbeResult {
  return {
    kind: 'git',
    cwd,
    isGitRepo: true,
    repoRoot,
    worktreeRoot: cwd,
    branch: 'main',
    isWorktree: repoRoot !== cwd,
    dirtyFiles,
    worktrees: [
      {
        path: repoRoot,
        branch: 'main',
        bare: false,
        detached: false,
        isMain: true,
      },
    ],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of dbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('GitProbeScheduler', () => {
  it('deduplicates active sessions sharing cwd and skips archived sessions', async () => {
    const { store, events } = createTestStore();
    store.ingestStatus({ id: 's1', cwd: '/repo/a' });
    store.ingestStatus({ id: 's2', cwd: '/repo/a' });
    store.ingestStatus({ id: 's3', cwd: '/repo/archived', status: 'archived' });
    events.length = 0;

    const probedCwds: string[] = [];
    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 10,
      concurrency: 2,
      probeFn: (cwd) => {
        probedCwds.push(cwd);
        return Promise.resolve(makeGitResult(cwd, ['src/index.ts']));
      },
    });

    const updated = await scheduler.probeAll();
    expect(probedCwds).toEqual(['/repo/a']);
    expect(updated).toHaveLength(2);
    expect(store.getSession('s1')?.conflictWithSessionIds).toEqual(['s2']);
    expect(store.getSession('s2')?.conflictWithSessionIds).toEqual(['s1']);
    expect(events).toHaveLength(2);

    // Second sweep with identical results causes zero updates or WS events.
    events.length = 0;
    const second = await scheduler.probeAll();
    expect(second).toEqual([]);
    expect(events).toHaveLength(0);

    await scheduler.stop();
  });

  it('enforces concurrency cap across many distinct cwds', async () => {
    const { store } = createTestStore();
    for (let i = 0; i < 6; i += 1) {
      store.ingestStatus({ id: `s-${String(i)}`, cwd: `/repo/p-${String(i)}` });
    }

    let activeCount = 0;
    let maxActive = 0;

    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 10,
      concurrency: 2,
      probeFn: async (cwd) => {
        activeCount += 1;
        maxActive = Math.max(maxActive, activeCount);
        await new Promise((resolve) => setTimeout(resolve, 15));
        activeCount -= 1;
        return makeGitResult(cwd, []);
      },
    });

    await scheduler.probeAll();
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(maxActive).toBe(2);

    await scheduler.stop();
  });

  it('debounces rapid scheduleCwd calls and triggers trailing re-probe if in-flight', async () => {
    const { store } = createTestStore();
    store.ingestStatus({ id: 's1', cwd: '/repo/debounce' });

    let callCount = 0;
    let releaseFirstProbe: (() => void) | undefined;

    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 20,
      concurrency: 2,
      probeFn: async (cwd) => {
        callCount += 1;
        if (callCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstProbe = resolve;
          });
          return makeGitResult(cwd, ['a.ts']);
        }
        return makeGitResult(cwd, ['a.ts', 'b.ts']);
      },
    });

    // Rapid schedule bursts collapse into one probe.
    scheduler.scheduleCwd('/repo/debounce');
    scheduler.scheduleCwd('/repo/debounce');
    scheduler.scheduleCwd('/repo/debounce');

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(callCount).toBe(1);

    // Re-scheduling while in-flight queues a trailing probe.
    scheduler.scheduleCwd('/repo/debounce');
    await new Promise((resolve) => setTimeout(resolve, 35));
    releaseFirstProbe?.();

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(callCount).toBe(2);
    expect(store.getSession('s1')?.dirtyFiles).toEqual(['a.ts', 'b.ts']);

    await scheduler.stop();
  });

  it('aborts in-flight probes on stop() and prevents post-stop store mutations', async () => {
    const { store } = createTestStore();
    store.ingestStatus({ id: 's1', cwd: '/repo/stop' });

    let abortedDuringProbe = false;
    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 10,
      concurrency: 1,
      probeFn: (cwd, options) =>
        new Promise<GitProbeResult>((resolve) => {
          options?.signal?.addEventListener('abort', () => {
            abortedDuringProbe = true;
            resolve(makeGitResult(cwd, ['should-not-apply.ts']));
          });
        }),
    });

    const probePromise = scheduler.probeCwd('/repo/stop');
    await new Promise((resolve) => setTimeout(resolve, 10));
    await scheduler.stop();
    await probePromise;

    expect(abortedDuringProbe).toBe(true);
    expect(store.getSession('s1')?.dirtyFiles).toEqual([]);
  });

  it('does not resurrect or assign conflicts to session archived mid-probe', async () => {
    const { store } = createTestStore();
    store.ingestStatus({ id: 's1', cwd: '/repo/shared' });
    store.ingestStatus({ id: 's2', cwd: '/repo/shared' });

    let releaseProbe: (() => void) | undefined;
    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 10,
      concurrency: 2,
      probeFn: async (cwd) => {
        await new Promise<void>((resolve) => {
          releaseProbe = resolve;
        });
        return makeGitResult(cwd, ['src/shared.ts']);
      },
    });

    const probePromise = scheduler.probeAll();
    await new Promise((resolve) => setTimeout(resolve, 10));
    store.archiveSession('s2');
    releaseProbe?.();
    await probePromise;

    expect(store.getSession('s2')?.status).toBe('archived');
    expect(store.getSession('s1')?.conflictWithSessionIds).toEqual([]);
    expect(store.getSession('s2')?.conflictWithSessionIds).toEqual([]);

    await scheduler.stop();
  });

  it('isolates probeFn throws/rejections and drains trailing pendingCwds', async () => {
    const { store } = createTestStore();
    store.ingestStatus({ id: 's-ok', cwd: '/repo/ok' });
    store.ingestStatus({ id: 's-reject', cwd: '/repo/reject' });
    store.ingestStatus({ id: 's-throw', cwd: '/repo/throw' });

    store.applyGitProbeResults(
      new Map([['/repo/reject', makeGitResult('/repo/reject', ['prior.ts'])]]),
    );

    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    let rejectCalls = 0;
    let releaseOk: (() => void) | undefined;
    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 0,
      concurrency: 3,
      probeFn: async (cwd) => {
        if (cwd === '/repo/reject') {
          rejectCalls += 1;
          if (rejectCalls === 1) {
            throw new Error('async failure');
          }
          return makeGitResult(cwd, ['recovered.ts']);
        }
        if (cwd === '/repo/throw') {
          return (() => {
            throw new Error('sync boom');
          })();
        }
        await new Promise<void>((resolve) => {
          releaseOk = resolve;
        });
        return makeGitResult(cwd, ['ok.ts']);
      },
    });

    const sweepPromise = scheduler.probeAll();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Queue a trailing probe for /repo/reject while it is still inFlightCwds.
    const trailingPromise = scheduler.probeCwd('/repo/reject');
    releaseOk?.();

    await Promise.all([sweepPromise, trailingPromise]);

    expect(store.getSession('s-ok')?.dirtyFiles).toEqual(['ok.ts']);
    expect(store.getSession('s-reject')?.dirtyFiles).toEqual(['recovered.ts']);
    expect(rejectCalls).toBe(2);
    expect(warnSpy).toHaveBeenCalled();

    await scheduler.stop();
  });

  it('enforces global concurrency across overlapping probeAll, probeCwd, and scheduleCwd', async () => {
    const { store } = createTestStore();
    store.ingestStatus({ id: 's1', cwd: '/repo/1' });
    store.ingestStatus({ id: 's2', cwd: '/repo/2' });
    store.ingestStatus({ id: 's3', cwd: '/repo/3' });
    store.ingestStatus({ id: 's4', cwd: '/repo/4' });

    let active = 0;
    let maxActive = 0;
    const probed: string[] = [];

    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 0,
      concurrency: 2,
      probeFn: async (cwd) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        probed.push(cwd);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        return makeGitResult(cwd, []);
      },
    });

    const pAll = scheduler.probeAll();
    const pCwd = scheduler.probeCwd('/repo/5');
    scheduler.scheduleCwd('/repo/6');

    await Promise.all([pAll, pCwd]);
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(maxActive).toBe(2);
    expect(new Set(probed)).toEqual(
      new Set([
        '/repo/1',
        '/repo/2',
        '/repo/3',
        '/repo/4',
        '/repo/5',
        '/repo/6',
      ]),
    );

    await scheduler.stop();
  });

  it('wakes queued semaphore waiters on stop() without running queued probes', async () => {
    const { store } = createTestStore();
    store.ingestStatus({ id: 's1', cwd: '/repo/q1' });
    store.ingestStatus({ id: 's2', cwd: '/repo/q2' });
    store.ingestStatus({ id: 's3', cwd: '/repo/q3' });

    const started: string[] = [];
    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 10,
      concurrency: 1,
      probeFn: (cwd, options) => {
        started.push(cwd);
        return new Promise<GitProbeResult>((resolve) => {
          options?.signal?.addEventListener('abort', () => {
            resolve(makeGitResult(cwd, ['post-stop.ts']));
          });
        });
      },
    });

    const probePromise = scheduler.probeAll();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(started).toEqual(['/repo/q1']);
    await scheduler.stop();
    await probePromise;

    expect(started).toEqual(['/repo/q1']);
    expect(store.getSession('s1')?.dirtyFiles).toEqual([]);
    expect(scheduler.getAllWorktrees().size).toBe(0);
  });

  it('prunes worktreesByRepoRoot on archive, empty sweep, mid-probe archive, and not_git', async () => {
    const { store } = createTestStore();
    store.ingestStatus({ id: 'sa', cwd: '/repo/a' });
    store.ingestStatus({ id: 'sb', cwd: '/repo/b' });

    let mode: 'git' | 'not_git' = 'git';
    const releaseMidProbes: Array<() => void> = [];
    let holdMidProbe = false;

    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 10,
      concurrency: 2,
      probeFn: async (cwd) => {
        if (holdMidProbe) {
          await new Promise<void>((resolve) => {
            releaseMidProbes.push(resolve);
          });
        }
        if (mode === 'not_git' && cwd === '/repo/b') {
          return {
            kind: 'not_git',
            cwd,
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
          };
        }
        return makeGitResult(cwd, []);
      },
    });

    await scheduler.probeAll();
    expect(scheduler.getWorktrees('/repo/a')).toHaveLength(1);
    expect(scheduler.getWorktrees('/repo/b')).toHaveLength(1);

    // Archiving repo A + probeAll() prunes A while retaining B.
    store.archiveSession('sa');
    await scheduler.probeAll();
    expect(scheduler.getWorktrees('/repo/a')).toEqual([]);
    expect(scheduler.getWorktrees('/repo/b')).toHaveLength(1);

    // Switching repo B to not_git prunes B.
    mode = 'not_git';
    await scheduler.probeAll();
    expect(scheduler.getAllWorktrees().size).toBe(0);

    // Mid-probe archive does not leave a stale worktree entry.
    mode = 'git';
    store.ingestStatus({ id: 'sc', cwd: '/repo/c' });
    holdMidProbe = true;
    const midProbePromise = scheduler.probeAll();
    await new Promise((resolve) => setTimeout(resolve, 10));
    store.archiveSession('sc');
    for (const release of releaseMidProbes.splice(0)) {
      release();
    }
    await midProbePromise;
    expect(scheduler.getWorktrees('/repo/c')).toEqual([]);

    // Empty probeAll() prunes any remaining cached entries.
    holdMidProbe = false;
    store.archiveSession('sb');
    store.ingestStatus({ id: 'sd', cwd: '/repo/d' });
    await scheduler.probeAll();
    expect(scheduler.getWorktrees('/repo/d')).toHaveLength(1);
    store.archiveSession('sd');
    await scheduler.probeAll();
    expect(scheduler.getAllWorktrees().size).toBe(0);

    await scheduler.stop();
  });

  it('triggers an immediate initial probeAll() on start() and ignores duplicate start()', async () => {
    const { store } = createTestStore();
    store.ingestStatus({ id: 's1', cwd: '/repo/init' });

    const probed: string[] = [];
    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 10,
      concurrency: 1,
      probeFn: (cwd) => {
        probed.push(cwd);
        return Promise.resolve(makeGitResult(cwd, ['init.ts']));
      },
    });

    scheduler.start();
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(probed).toEqual(['/repo/init']);
    expect(store.getSession('s1')?.dirtyFiles).toEqual(['init.ts']);

    await scheduler.stop();
  });
});
