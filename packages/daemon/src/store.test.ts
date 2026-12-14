import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS,
  type WsEvent,
  sessionStateSchema,
} from '@agy-deck/shared';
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

function createStore(initialNow: number): {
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
  for (const db of ctx.dbs.splice(0)) {
    db.close();
  }
  for (const dir of ctx.tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
});
