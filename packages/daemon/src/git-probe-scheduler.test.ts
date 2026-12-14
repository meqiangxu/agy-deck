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
  vi.useRealTimers();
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

  it('starts periodic probes idempotently, handles rejections, and stops cleanly', async () => {
    vi.useFakeTimers();
    const { store } = createTestStore();
    store.ingestStatus({ id: 's1', cwd: '/repo/interval' });

    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    let shouldFail = false;
    let probeCount = 0;

    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 1_000,
      timeoutMs: 500,
      debounceMs: 10,
      concurrency: 1,
      probeFn: (cwd) => {
        probeCount += 1;
        if (shouldFail) {
          return Promise.reject(new Error('sweep boom'));
        }
        return Promise.resolve(makeGitResult(cwd, []));
      },
    });

    scheduler.start();
    scheduler.start();

    await vi.advanceTimersByTimeAsync(1_000);
    // 1 immediate probe on start() + 1 periodic probe at 1_000ms.
    expect(probeCount).toBe(2);

    shouldFail = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(probeCount).toBe(3);
    expect(warnSpy).toHaveBeenCalledWith(
      '[daemon] Git probe failed for /repo/interval: sweep boom',
    );

    await scheduler.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probeCount).toBe(3);

    // Calling start() after stop() is a no-op.
    scheduler.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probeCount).toBe(3);
  });

  it('returns defensive copies from getWorktrees() and getAllWorktrees()', async () => {
    const { store } = createTestStore();
    const repoA = path.resolve('/repo/alpha');
    const repoB = path.resolve('/repo/beta');
    store.ingestStatus({ id: 's1', cwd: repoA });
    store.ingestStatus({ id: 's2', cwd: repoB });

    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 10,
      concurrency: 2,
      probeFn: (cwd) => Promise.resolve(makeGitResult(cwd, [], cwd)),
    });

    expect(scheduler.getWorktrees('/repo/unknown')).toEqual([]);

    await scheduler.probeAll();

    const unnormalizedA = path.join(repoA, '..', 'alpha');
    const worktreesA = scheduler.getWorktrees(unnormalizedA);
    expect(worktreesA).toHaveLength(1);
    expect(worktreesA[0]?.path).toBe(repoA);

    // Mutating returned array or entry must not mutate cached state.
    if (worktreesA[0]) {
      worktreesA[0].branch = 'mutated';
    }
    worktreesA.push({
      path: '/repo/fake',
      bare: false,
      detached: false,
      isMain: false,
    });
    expect(scheduler.getWorktrees(repoA)).toHaveLength(1);
    expect(scheduler.getWorktrees(repoA)[0]?.branch).toBe('main');

    const all = scheduler.getAllWorktrees();
    expect(all.size).toBe(2);
    expect(all.get(repoA)?.[0]?.branch).toBe('main');
    expect(all.get(repoB)?.[0]?.path).toBe(repoB);

    const clonedA = all.get(repoA);
    if (clonedA?.[0]) {
      clonedA[0].branch = 'mutated-map';
    }
    expect(scheduler.getWorktrees(repoA)[0]?.branch).toBe('main');

    await scheduler.stop();
  });

  it('handles debounceMs === 0, debounced rejections, and post-stop no-ops', async () => {
    vi.useFakeTimers();
    const { store } = createTestStore();
    store.ingestStatus({ id: 's1', cwd: '/repo/zero' });
    store.ingestStatus({ id: 's2', cwd: '/repo/nonzero' });

    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    const zeroScheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 0,
      concurrency: 1,
      probeFn: () => Promise.reject(new Error('zero debounce boom')),
    });

    zeroScheduler.scheduleCwd('/repo/zero');
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }
    expect(warnSpy).toHaveBeenCalledWith(
      '[daemon] Git probe failed for /repo/zero: zero debounce boom',
    );

    const delayedScheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 50,
      concurrency: 1,
      probeFn: () => Promise.reject(new Error('delayed debounce boom')),
    });

    delayedScheduler.scheduleCwd('/repo/nonzero');
    await vi.advanceTimersByTimeAsync(50);
    expect(warnSpy).toHaveBeenCalledWith(
      '[daemon] Git probe failed for /repo/nonzero: delayed debounce boom',
    );
    expect(warnSpy).toHaveBeenCalledTimes(2);

    await zeroScheduler.stop();
    await delayedScheduler.stop();

    zeroScheduler.scheduleCwd('/repo/zero');
    expect(await zeroScheduler.probeAll()).toEqual([]);
    expect(await zeroScheduler.probeCwd('/repo/zero')).toEqual([]);
  });

  it('guards probeAll() against re-entrancy and skips empty sweeps', async () => {
    const { store } = createTestStore();
    let probeCount = 0;
    let releaseFirst: (() => void) | undefined;

    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 10,
      concurrency: 1,
      probeFn: async (cwd) => {
        probeCount += 1;
        if (probeCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return makeGitResult(cwd, []);
      },
    });

    expect(await scheduler.probeAll()).toEqual([]);
    expect(probeCount).toBe(0);

    store.ingestStatus({ id: 's1', cwd: '/repo/reentrant' });
    const firstSweep = scheduler.probeAll();
    const concurrentSweep = await scheduler.probeAll();

    expect(concurrentSweep).toEqual([]);
    expect(probeCount).toBe(1);

    releaseFirst?.();
    await firstSweep;

    await scheduler.probeAll();
    expect(probeCount).toBe(2);

    await scheduler.stop();
  });

  it('logs warnings for error probe results unless stopped before settling', async () => {
    const { store } = createTestStore();
    const cwdA = path.resolve('/repo/err-a');
    const cwdB = path.resolve('/repo/err-b');
    store.ingestStatus({ id: 's1', cwd: cwdA });
    store.ingestStatus({ id: 's2', cwd: cwdB });

    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    let releaseDelayed: (() => void) | undefined;
    const scheduler = new GitProbeScheduler({
      store,
      intervalMs: 60_000,
      timeoutMs: 1_000,
      debounceMs: 10,
      concurrency: 1,
      probeFn: async (cwd) => {
        if (cwd === cwdA) {
          return {
            kind: 'error',
            cwd,
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
            error: 'git timed out',
          };
        }
        if (cwd === cwdB) {
          return {
            kind: 'error',
            cwd,
            isGitRepo: false,
            isWorktree: false,
            dirtyFiles: [],
            worktrees: [],
          };
        }
        await new Promise<void>((resolve) => {
          releaseDelayed = resolve;
        });
        return {
          kind: 'error',
          cwd,
          isGitRepo: false,
          isWorktree: false,
          dirtyFiles: [],
          worktrees: [],
          error: 'late error',
        };
      },
    });

    await scheduler.probeAll();
    expect(warnSpy).toHaveBeenCalledWith(
      `[daemon] Git probe failed for ${cwdA}: git timed out`,
    );
    expect(warnSpy).toHaveBeenCalledWith(
      `[daemon] Git probe failed for ${cwdB}: unknown error`,
    );

    warnSpy.mockClear();
    const delayedProbe = scheduler.probeCwd('/repo/err-late');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const stopPromise = scheduler.stop();
    releaseDelayed?.();
    await Promise.all([stopPromise, delayedProbe]);

    expect(warnSpy).not.toHaveBeenCalled();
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
