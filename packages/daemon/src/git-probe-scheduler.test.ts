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
});
