import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LIFECYCLE_IDLE_TIMEOUT_MS } from './config.js';
import { DaemonDatabase } from './db.js';
import { DaemonStore } from './store.js';
import { HeartbeatWatchdog } from './watchdog.js';

const openDbs: DaemonDatabase[] = [];

function createTestStore(nowValue = 10_000): {
  db: DaemonDatabase;
  store: DaemonStore;
} {
  const db = new DaemonDatabase(':memory:');
  openDbs.push(db);
  const store = new DaemonStore({ db, now: () => nowValue });
  return { db, store };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const db of openDbs.splice(0)) {
    db.close();
  }
});

describe('HeartbeatWatchdog', () => {
  it('invokes downgradeStaleRunningSessions on each interval and unrefs timer', () => {
    vi.useFakeTimers();
    const { store } = createTestStore();
    const spy = vi.spyOn(store, 'downgradeStaleRunningSessions');
    const unrefSpy = vi.fn();
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(
      (fn: () => void, ms?: number) => {
        const handle = realSetInterval(fn, ms);
        handle.unref = unrefSpy;
        return handle;
      },
    );

    const watchdog = new HeartbeatWatchdog({
      store,
      idleTimeoutMs: 15_000,
      intervalMs: 5_000,
    });

    watchdog.start();
    expect(unrefSpy).toHaveBeenCalledTimes(1);
    expect(spy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5_000);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(15_000, DEFAULT_LIFECYCLE_IDLE_TIMEOUT_MS);

    vi.advanceTimersByTime(10_000);
    expect(spy).toHaveBeenCalledTimes(3);

    watchdog.stop();
  });

  it('treats start() and stop() as idempotent and resumes after restart', () => {
    vi.useFakeTimers();
    const { store } = createTestStore();
    const spy = vi.spyOn(store, 'downgradeStaleRunningSessions');

    const watchdog = new HeartbeatWatchdog({
      store,
      idleTimeoutMs: 15_000,
      intervalMs: 1_000,
    });

    // stop() before start() is a safe no-op.
    watchdog.stop();

    watchdog.start();
    watchdog.start();
    vi.advanceTimersByTime(1_000);
    expect(spy).toHaveBeenCalledTimes(1);

    watchdog.stop();
    watchdog.stop();
    vi.advanceTimersByTime(5_000);
    expect(spy).toHaveBeenCalledTimes(1);

    watchdog.start();
    vi.advanceTimersByTime(1_000);
    expect(spy).toHaveBeenCalledTimes(2);

    watchdog.stop();
  });

  it('logs tick errors and continues running subsequent intervals', () => {
    vi.useFakeTimers();
    const { store } = createTestStore();
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const downgradeSpy = vi
      .spyOn(store, 'downgradeStaleRunningSessions')
      .mockImplementationOnce(() => {
        throw new Error('db locked');
      })
      .mockReturnValue([]);

    const watchdog = new HeartbeatWatchdog({
      store,
      idleTimeoutMs: 15_000,
      intervalMs: 1_000,
    });

    watchdog.start();
    vi.advanceTimersByTime(1_000);
    expect(errorSpy).toHaveBeenCalledWith(
      '[daemon] Watchdog tick failed:',
      expect.any(Error),
    );

    vi.advanceTimersByTime(1_000);
    expect(downgradeSpy).toHaveBeenCalledTimes(2);

    watchdog.stop();
  });

  it('returns downgraded sessions when tick() is called directly', () => {
    let now = 1_000;
    const db = new DaemonDatabase(':memory:');
    openDbs.push(db);
    const store = new DaemonStore({ db, now: () => now });

    store.ingestStatus({
      id: 'stale-1',
      cwd: '/workspace/app',
      status: 'running',
      updatedAt: 1_000,
    });

    now = 20_000;
    const watchdog = new HeartbeatWatchdog({
      store,
      idleTimeoutMs: 15_000,
      intervalMs: 5_000,
    });

    const downgraded = watchdog.tick();
    expect(downgraded).toHaveLength(1);
    expect(downgraded[0]?.id).toBe('stale-1');
    expect(downgraded[0]?.status).toBe('idle');
  });

  it('forwards custom lifecycleIdleTimeoutMs and applies per-source thresholds', () => {
    let now = 1_000;
    const db = new DaemonDatabase(':memory:');
    openDbs.push(db);
    const store = new DaemonStore({ db, now: () => now });
    const spy = vi.spyOn(store, 'downgradeStaleRunningSessions');

    store.ingestStatus({
      id: 'sl-1',
      cwd: '/workspace/sl',
      status: 'running',
      heartbeatSource: 'statusline',
    });
    store.ingestStatus({
      id: 'lc-1',
      cwd: '/workspace/lc',
      status: 'running',
      heartbeatSource: 'lifecycle',
    });

    const watchdog = new HeartbeatWatchdog({
      store,
      idleTimeoutMs: 15_000,
      lifecycleIdleTimeoutMs: 60_000,
      intervalMs: 5_000,
    });

    now = 16_000;
    const first = watchdog.tick();
    expect(spy).toHaveBeenCalledWith(15_000, 60_000);
    expect(first.map((session) => session.id)).toEqual(['sl-1']);
    expect(store.getSession('lc-1')?.status).toBe('running');

    now = 61_000;
    const second = watchdog.tick();
    expect(second.map((session) => session.id)).toEqual(['lc-1']);
  });
});
