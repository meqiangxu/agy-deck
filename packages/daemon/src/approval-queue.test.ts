import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_APPROVAL_TIMEOUT_MS, type WsEvent } from '@agy-deck/shared';
import {
  ApprovalAbortedError,
  ApprovalQueue,
  ApprovalQueueClosedError,
} from './approval-queue.js';
import { DaemonDatabase } from './db.js';
import { DaemonStore } from './store.js';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_MISSING = '99999999-9999-4999-8999-999999999999';

const openDbs: DaemonDatabase[] = [];
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-approval-unit-'));
  tempDirs.push(dir);
  return dir;
}

function createStoreContext(initialNow = 1_000): {
  db: DaemonDatabase;
  store: DaemonStore;
  events: WsEvent[];
  setNow: (value: number) => void;
} {
  let currentNow = initialNow;
  const db = new DaemonDatabase(':memory:');
  openDbs.push(db);
  const events: WsEvent[] = [];
  const store = new DaemonStore({
    db,
    now: () => currentNow,
    onEvent: (event) => {
      events.push(event);
    },
  });
  return {
    db,
    store,
    events,
    setNow: (value: number) => {
      currentNow = value;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('DaemonStore approval lifecycle', () => {
  it('creates pending approval for unknown session with projects.json enrichment', () => {
    const dir = createTempDir();
    const cachePath = path.join(dir, 'projects.json');
    fs.writeFileSync(
      cachePath,
      JSON.stringify([
        {
          cwd: '/workspace/my-app',
          title: 'my-app (enriched)',
          repoRoot: '/workspace/my-app',
          branch: 'feat/approvals',
        },
      ]),
    );

    const { db, store, events } = createStoreContext(5_000);
    store.hydrate(cachePath);

    const toolInput = { command: 'rm -rf tmp', nested: { force: true } };
    const { approval, session } = store.createPendingApproval({
      id: UUID_1,
      sessionId: 'sess-unknown',
      cwd: '/workspace/my-app',
      toolName: 'run_command',
      toolInput,
    });

    toolInput.nested.force = false;
    expect(approval.toolInput).toEqual({
      command: 'rm -rf tmp',
      nested: { force: true },
    });
    expect(approval.status).toBe('pending');
    expect('reason' in approval).toBe(false);

    expect(session.status).toBe('blocked');
    expect(session.title).toBe('my-app (enriched)');
    expect(session.repoRoot).toBe('/workspace/my-app');
    expect(session.branch).toBe('feat/approvals');
    expect(session.currentAction).toBe('Waiting for approval: run_command');

    expect(events.map((event) => event.type)).toEqual([
      'SESSION_UPSERT',
      'APPROVAL_CREATED',
    ]);

    const activity = db.listActivity('sess-unknown');
    expect(activity[0]?.eventType).toBe('APPROVAL_CREATED');
  });

  it('keeps blocked session until all concurrent pending approvals resolve', () => {
    const { db, store, setNow } = createStoreContext(1_000);
    store.ingestStatus({
      id: 'sess-multi',
      cwd: '/workspace/app',
      status: 'running',
      currentAction: 'Editing',
    });

    setNow(2_000);
    store.createPendingApproval({
      id: UUID_1,
      sessionId: 'sess-multi',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: { command: 'echo 1' },
    });

    setNow(3_000);
    store.createPendingApproval({
      id: UUID_2,
      sessionId: 'sess-multi',
      cwd: '/workspace/app',
      toolName: 'write_file',
      toolInput: { path: 'a.ts' },
    });

    expect(store.getSession('sess-multi')?.status).toBe('blocked');

    setNow(4_000);
    const first = store.resolveApproval(UUID_1, { status: 'approved' });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.session?.status).toBe('blocked');
      expect(first.session?.currentAction).toBe(
        'Waiting for approval: write_file',
      );
      expect('reason' in first.approval).toBe(false);
    }

    // Watchdog should not downgrade while still blocked.
    expect(store.downgradeStaleRunningSessions(100)).toEqual([]);

    setNow(5_000);
    const second = store.resolveApproval(UUID_2, {
      status: 'rejected',
      reason: 'Blocked by policy',
    });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.approval.reason).toBe('Blocked by policy');
      expect(second.session?.status).toBe('running');
      expect(second.session?.currentAction).toBe(
        'Approval rejected: write_file',
      );
    }

    // Watchdog heartbeat was refreshed at t=5_000.
    setNow(5_500);
    expect(store.downgradeStaleRunningSessions(1_000)).toEqual([]);
    setNow(6_000);
    expect(store.downgradeStaleRunningSessions(1_000)).toHaveLength(1);

    const persisted = db.listApprovals().find((item) => item.id === UUID_2);
    expect(persisted?.status).toBe('rejected');
    expect(persisted?.reason).toBe('Blocked by policy');
  });

  it('does not revert an archived session to running when approval resolves', () => {
    const { store, setNow } = createStoreContext(1_000);
    store.createPendingApproval({
      id: UUID_1,
      sessionId: 'sess-archived',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: { command: 'ls' },
    });

    setNow(2_000);
    store.archiveSession('sess-archived');
    expect(store.getSession('sess-archived')?.status).toBe('archived');

    setNow(3_000);
    const resolved = store.resolveApproval(UUID_1, {
      status: 'timeout',
      reason: 'Timed out',
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.session).toBeUndefined();
    }
    expect(store.getSession('sess-archived')?.status).toBe('archived');
  });
});

describe('ApprovalQueue', () => {
  it('validates defaultTimeoutMs in constructor', () => {
    const { store } = createStoreContext();
    expect(
      () => new ApprovalQueue({ store, defaultTimeoutMs: 1 }),
    ).not.toThrow();
    expect(
      () =>
        new ApprovalQueue({
          store,
          defaultTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
        }),
    ).not.toThrow();
    expect(() => new ApprovalQueue({ store, defaultTimeoutMs: 0 })).toThrow(
      RangeError,
    );
    expect(() => new ApprovalQueue({ store, defaultTimeoutMs: 1.5 })).toThrow(
      RangeError,
    );
    expect(
      () =>
        new ApprovalQueue({
          store,
          defaultTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS + 1,
        }),
    ).toThrow(RangeError);
    expect(
      () => new ApprovalQueue({ store, defaultTimeoutMs: 2_147_483_648 }),
    ).toThrow(RangeError);
  });

  it('resolves waitForApproval on allow and deny with reason', async () => {
    const { store } = createStoreContext();
    const ids = [UUID_1, UUID_2];
    const queue = new ApprovalQueue({
      store,
      generateId: () => ids.shift() ?? UUID_3,
    });

    const allowPromise = queue.waitForApproval({
      sessionId: 'sess-1',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: { command: 'pnpm test' },
    });
    expect(queue.getPendingCount()).toBe(1);
    expect(queue.hasPending(UUID_1)).toBe(true);

    const allowRes = queue.decide(UUID_1, { decision: 'allow' });
    expect(allowRes.ok).toBe(true);
    await expect(allowPromise).resolves.toEqual({
      approvalId: UUID_1,
      status: 'approved',
      decision: 'allow',
    });
    expect(queue.getPendingCount()).toBe(0);

    const denyPromise = queue.waitForApproval({
      sessionId: 'sess-1',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: { command: 'rm -rf /' },
    });
    const denyRes = queue.decide(UUID_2, {
      decision: 'deny',
      reason: 'Unsafe command',
    });
    expect(denyRes.ok).toBe(true);
    await expect(denyPromise).resolves.toEqual({
      approvalId: UUID_2,
      status: 'rejected',
      decision: 'deny',
      reason: 'Unsafe command',
    });

    expect(queue.decide(UUID_2, { decision: 'allow' })).toEqual({
      ok: false,
      reason: 'already_resolved',
    });
    expect(queue.decide(UUID_MISSING, { decision: 'allow' })).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });

  it('expires timed-out waits and cleans up pendingResolvers', async () => {
    vi.useFakeTimers();
    const { store } = createStoreContext();
    const queue = new ApprovalQueue({
      store,
      defaultTimeoutMs: 5_000,
      generateId: () => UUID_1,
    });

    const waitPromise = queue.waitForApproval({
      sessionId: 'sess-timeout',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: { command: 'sleep 10' },
      timeoutMs: 100,
    });

    expect(queue.getPendingCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(100);

    await expect(waitPromise).resolves.toEqual({
      approvalId: UUID_1,
      status: 'timeout',
      decision: 'deny',
      reason: 'Approval timed out',
    });
    expect(queue.getPendingCount()).toBe(0);
    expect(store.getApproval(UUID_1)?.status).toBe('timeout');
    expect(store.getSession('sess-timeout')?.status).toBe('running');
  });

  it('handles AbortSignal before registration and mid-wait', async () => {
    const { store } = createStoreContext();
    const queue = new ApprovalQueue({
      store,
      generateId: () => UUID_1,
    });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      queue.waitForApproval(
        {
          sessionId: 'sess-abort',
          cwd: '/workspace/app',
          toolName: 'run_command',
          toolInput: {},
        },
        preAborted.signal,
      ),
    ).rejects.toBeInstanceOf(ApprovalAbortedError);
    expect(queue.getPendingCount()).toBe(0);
    expect(store.getSnapshot().approvals).toEqual([]);

    const controller = new AbortController();
    const waitPromise = queue.waitForApproval(
      {
        sessionId: 'sess-abort',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: {},
      },
      controller.signal,
    );
    expect(queue.getPendingCount()).toBe(1);
    controller.abort();

    await expect(waitPromise).resolves.toEqual({
      approvalId: UUID_1,
      status: 'timeout',
      decision: 'deny',
      reason: 'Client disconnected',
    });
    expect(queue.getPendingCount()).toBe(0);
    expect(store.getApproval(UUID_1)?.status).toBe('timeout');
  });

  it('resolves all waiters on shutdown and rejects subsequent waits', async () => {
    const { store } = createStoreContext();
    const ids = [UUID_1, UUID_2];
    const queue = new ApprovalQueue({
      store,
      generateId: () => ids.shift() ?? UUID_3,
    });

    const p1 = queue.waitForApproval({
      sessionId: 'sess-1',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: {},
    });
    const p2 = queue.waitForApproval({
      sessionId: 'sess-2',
      cwd: '/workspace/app',
      toolName: 'write_file',
      toolInput: {},
    });

    expect(queue.shutdown()).toBe(2);
    expect(queue.shutdown()).toBe(0);
    expect(queue.getPendingCount()).toBe(0);

    await expect(p1).resolves.toEqual({
      approvalId: UUID_1,
      status: 'timeout',
      decision: 'deny',
      reason: 'Daemon shutting down',
    });
    await expect(p2).resolves.toEqual({
      approvalId: UUID_2,
      status: 'timeout',
      decision: 'deny',
      reason: 'Daemon shutting down',
    });

    await expect(
      queue.waitForApproval({
        sessionId: 'sess-3',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: {},
      }),
    ).rejects.toBeInstanceOf(ApprovalQueueClosedError);
  });

  it('can decide mock approvals seeded directly in DaemonStore', () => {
    const { store } = createStoreContext(100_000);
    const queue = new ApprovalQueue({ store });
    const mock = store.seedMockData();
    const mockId = mock.approvals[0]?.id ?? '';

    const result = queue.decide(mockId, { decision: 'allow' });
    expect(result.ok).toBe(true);
    expect(store.getApproval(mockId)?.status).toBe('approved');
    expect(store.getSession('mock-session-billing')?.status).toBe('running');
  });

  it('expires orphaned pending approvals without touching active waiters', async () => {
    const { store } = createStoreContext(10_000);
    store.createPendingApproval({
      id: UUID_1,
      sessionId: 'sess-orphan',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: { command: 'ls' },
    });

    const queue = new ApprovalQueue({
      store,
      generateId: () => UUID_2,
    });
    const activeWait = queue.waitForApproval({
      sessionId: 'sess-active',
      cwd: '/workspace/app',
      toolName: 'write_file',
      toolInput: { path: 'a.ts' },
    });

    const snapshotSpy = vi.spyOn(store, 'getSnapshot');
    const pendingSpy = vi.spyOn(store, 'getPendingApprovals');
    expect(queue.expireOrphanedApprovals('Daemon restarted')).toBe(1);
    expect(pendingSpy).toHaveBeenCalledTimes(1);
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(store.getApproval(UUID_1)?.status).toBe('timeout');
    expect(store.getApproval(UUID_1)?.reason).toBe('Daemon restarted');
    expect(store.getSession('sess-orphan')?.status).toBe('running');
    expect(store.getApproval(UUID_2)?.status).toBe('pending');
    expect(store.getSession('sess-active')?.status).toBe('blocked');

    queue.decide(UUID_2, { decision: 'allow' });
    await activeWait;
  });

  it('respects resolved retention cap when expiring multiple orphaned approvals', () => {
    const dir = createTempDir();
    const db = new DaemonDatabase(path.join(dir, 'daemon.db'), {
      maxResolvedApprovals: 1,
    });
    openDbs.push(db);
    let currentNow = 1_000;
    const store = new DaemonStore({
      db,
      now: () => currentNow,
    });

    store.createPendingApproval({
      id: UUID_1,
      sessionId: 'sess-orphan-1',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: {},
    });
    currentNow += 1_000;
    store.createPendingApproval({
      id: UUID_2,
      sessionId: 'sess-orphan-2',
      cwd: '/workspace/app',
      toolName: 'write_file',
      toolInput: {},
    });

    const queue = new ApprovalQueue({ store });
    expect(queue.expireOrphanedApprovals('Daemon restarted')).toBe(2);
    expect(store.getPendingApprovals()).toEqual([]);
    expect(store.getSnapshot().approvals.map((a) => a.id)).toEqual([UUID_2]);
    expect(db.listApprovals().map((a) => a.id)).toEqual([UUID_2]);
  });

  it('resolves fail-closed if store.resolveApproval throws on timeout', async () => {
    vi.useFakeTimers();
    const { store } = createStoreContext(10_000);
    const queue = new ApprovalQueue({
      store,
      defaultTimeoutMs: 5_000,
      generateId: () => UUID_1,
    });

    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const dbError = new Error('db write failed');
    vi.spyOn(store, 'resolveApproval').mockImplementation(() => {
      throw dbError;
    });

    const waitPromise = queue.waitForApproval({
      sessionId: 'sess-timeout-err',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: {},
    });

    await vi.advanceTimersByTimeAsync(5_000);

    await expect(waitPromise).resolves.toEqual({
      approvalId: UUID_1,
      status: 'timeout',
      decision: 'deny',
      reason: 'Approval timed out',
    });
    expect(queue.getPendingCount()).toBe(0);
    expect(queue.hasPending(UUID_1)).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      `[daemon] Failed to persist timeout for approval "${UUID_1}":`,
      dbError,
    );
  });

  it('resolves immediately when synchronous onEvent subscriber calls decide()', async () => {
    vi.useFakeTimers();
    const db = new DaemonDatabase(':memory:');
    openDbs.push(db);

    const ids = [`  ${UUID_1}  `, UUID_2];
    const queueRef: { current?: ApprovalQueue } = {};
    const store = new DaemonStore({
      db,
      now: () => 1_000,
      onEvent: (event) => {
        if (event.type !== 'APPROVAL_CREATED' || !queueRef.current) {
          return;
        }
        expect(queueRef.current.hasPending(` ${event.payload.id} `)).toBe(true);
        if (event.payload.id === UUID_1) {
          queueRef.current.decide(event.payload.id, { decision: 'allow' });
        } else {
          queueRef.current.decide(event.payload.id, {
            decision: 'deny',
            reason: 'Denied synchronously',
          });
        }
      },
    });

    const queue = new ApprovalQueue({
      store,
      defaultTimeoutMs: 5_000,
      generateId: () => ids.shift() ?? UUID_3,
    });
    queueRef.current = queue;

    const allowController = new AbortController();
    const allowRemoveSpy = vi.spyOn(
      allowController.signal,
      'removeEventListener',
    );
    const allowPromise = queue.waitForApproval(
      {
        sessionId: 'sess-sync',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: { command: 'echo ok' },
      },
      allowController.signal,
    );

    await expect(allowPromise).resolves.toEqual({
      approvalId: UUID_1,
      status: 'approved',
      decision: 'allow',
    });
    expect(allowRemoveSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(queue.getPendingCount()).toBe(0);
    expect(queue.hasPending(UUID_1)).toBe(false);

    const denyPromise = queue.waitForApproval({
      sessionId: 'sess-sync',
      cwd: '/workspace/app',
      toolName: 'write_file',
      toolInput: { path: 'x.ts' },
    });

    await expect(denyPromise).resolves.toEqual({
      approvalId: UUID_2,
      status: 'rejected',
      decision: 'deny',
      reason: 'Denied synchronously',
    });
    expect(queue.getPendingCount()).toBe(0);

    const resolveSpy = vi.spyOn(store, 'resolveApproval');
    await vi.advanceTimersByTimeAsync(10_000);
    allowController.abort();
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it('cleans up pendingResolvers, timer, and abort listener when createPendingApproval throws', async () => {
    vi.useFakeTimers();
    const { store } = createStoreContext(10_000);
    const queue = new ApprovalQueue({
      store,
      defaultTimeoutMs: 5_000,
      generateId: () => UUID_1,
    });

    const createError = new Error('sqlite insert failed');
    vi.spyOn(store, 'createPendingApproval').mockImplementation(() => {
      throw createError;
    });
    const resolveSpy = vi.spyOn(store, 'resolveApproval');

    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

    await expect(
      queue.waitForApproval(
        {
          sessionId: 'sess-throw',
          cwd: '/workspace/app',
          toolName: 'run_command',
          toolInput: {},
        },
        controller.signal,
      ),
    ).rejects.toThrow(createError);

    expect(queue.getPendingCount()).toBe(0);
    expect(queue.hasPending(UUID_1)).toBe(false);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));

    await vi.advanceTimersByTimeAsync(10_000);
    controller.abort();
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it('preserves existing waiter when generateId collides with an active pending approval', async () => {
    const { store } = createStoreContext(10_000);
    const queue = new ApprovalQueue({
      store,
      generateId: () => UUID_1,
    });

    const firstWait = queue.waitForApproval({
      sessionId: 'sess-collide-1',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: { command: 'ls' },
    });
    expect(queue.getPendingCount()).toBe(1);
    expect(queue.hasPending(UUID_1)).toBe(true);

    await expect(
      queue.waitForApproval({
        sessionId: 'sess-collide-2',
        cwd: '/workspace/app',
        toolName: 'write_file',
        toolInput: { path: 'a.ts' },
      }),
    ).rejects.toThrow(`Approval "${UUID_1}" already exists`);

    expect(queue.getPendingCount()).toBe(1);
    expect(queue.hasPending(UUID_1)).toBe(true);

    const decision = queue.decide(UUID_1, { decision: 'allow' });
    expect(decision.ok).toBe(true);
    await expect(firstWait).resolves.toEqual({
      approvalId: UUID_1,
      status: 'approved',
      decision: 'allow',
    });
    expect(queue.getPendingCount()).toBe(0);
  });

  it('preserves active waiter when store.resolveApproval throws during decide()', async () => {
    const { store } = createStoreContext(10_000);
    const queue = new ApprovalQueue({
      store,
      generateId: () => UUID_1,
    });

    const waitPromise = queue.waitForApproval({
      sessionId: 'sess-resolve-err',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: {},
    });

    const resolveError = new Error('transient db write error');
    const originalResolve = store.resolveApproval.bind(store);
    const resolveSpy = vi
      .spyOn(store, 'resolveApproval')
      .mockImplementationOnce(() => {
        throw resolveError;
      })
      .mockImplementation((id, resolution) => originalResolve(id, resolution));

    expect(() => queue.decide(UUID_1, { decision: 'allow' })).toThrow(
      resolveError,
    );
    expect(queue.getPendingCount()).toBe(1);
    expect(queue.hasPending(UUID_1)).toBe(true);

    const settled = await Promise.race([
      waitPromise.then(() => 'settled'),
      Promise.resolve('pending'),
    ]);
    expect(settled).toBe('pending');

    const retryResult = queue.decide(UUID_1, { decision: 'allow' });
    expect(retryResult.ok).toBe(true);
    expect(resolveSpy).toHaveBeenCalledTimes(2);
    await expect(waitPromise).resolves.toEqual({
      approvalId: UUID_1,
      status: 'approved',
      decision: 'allow',
    });
    expect(queue.getPendingCount()).toBe(0);
  });

  it('cancelSessionApprovals settles active waiters for target session only', async () => {
    vi.useFakeTimers();
    const { store } = createStoreContext(1_000);
    const ids = [UUID_1, UUID_2, UUID_3];
    const queue = new ApprovalQueue({
      store,
      generateId: () => ids.shift() ?? UUID_MISSING,
    });

    const p1 = queue.waitForApproval({
      sessionId: 'sess-a',
      cwd: '/workspace/a',
      toolName: 'run_command',
      toolInput: { command: 'echo 1' },
      timeoutMs: 10_000,
    });
    const p2 = queue.waitForApproval({
      sessionId: 'sess-a',
      cwd: '/workspace/a',
      toolName: 'write_file',
      toolInput: { path: 'a.ts' },
      timeoutMs: 10_000,
    });
    const pOther = queue.waitForApproval({
      sessionId: 'sess-b',
      cwd: '/workspace/b',
      toolName: 'run_command',
      toolInput: { command: 'echo 2' },
      timeoutMs: 10_000,
    });

    expect(queue.getPendingCount()).toBe(3);

    const settled = queue.cancelSessionApprovals('sess-a');
    expect(settled).toBe(2);
    expect(queue.getPendingCount()).toBe(1);
    expect(queue.hasPending(UUID_1)).toBe(false);
    expect(queue.hasPending(UUID_2)).toBe(false);
    expect(queue.hasPending(UUID_3)).toBe(true);

    await expect(p1).resolves.toEqual({
      approvalId: UUID_1,
      status: 'rejected',
      decision: 'deny',
      reason: 'Session archived',
    });
    await expect(p2).resolves.toEqual({
      approvalId: UUID_2,
      status: 'rejected',
      decision: 'deny',
      reason: 'Session archived',
    });

    // Idempotent second call
    expect(queue.cancelSessionApprovals('sess-a')).toBe(0);
    expect(queue.cancelSessionApprovals('   ')).toBe(0);
    expect(queue.cancelSessionApprovals('non-existent')).toBe(0);

    // Other session's waiter is unaffected and can still be decided
    const otherRes = queue.decide(UUID_3, { decision: 'allow' });
    expect(otherRes.ok).toBe(true);
    await expect(pOther).resolves.toEqual({
      approvalId: UUID_3,
      status: 'approved',
      decision: 'allow',
    });
    expect(queue.getPendingCount()).toBe(0);
  });

  it('cancelSessionApprovals resolves store-only approvals and supports custom reason', () => {
    const { store } = createStoreContext(1_000_000);
    const queue = new ApprovalQueue({ store });

    store.seedMockData();
    store.createPendingApproval({
      id: UUID_3,
      sessionId: 'sess-store-only',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: { command: 'ls' },
    });

    expect(store.hasPendingApproval('sess-store-only')).toBe(true);
    expect(store.hasPendingApproval('mock-session-billing')).toBe(true);

    const count1 = queue.cancelSessionApprovals(
      'sess-store-only',
      'Custom archive reason',
    );
    expect(count1).toBe(1);
    expect(store.hasPendingApproval('sess-store-only')).toBe(false);
    expect(store.getApproval(UUID_3)).toMatchObject({
      status: 'rejected',
      reason: 'Custom archive reason',
    });

    const countMock = queue.cancelSessionApprovals('mock-session-billing');
    expect(countMock).toBe(1);
    expect(store.hasPendingApproval('mock-session-billing')).toBe(false);
  });

  it('cancelSessionApprovals resolves waiter even if store.resolveApproval throws', async () => {
    const { store } = createStoreContext(3_000);
    const queue = new ApprovalQueue({
      store,
      generateId: () => UUID_1,
    });
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const waitPromise = queue.waitForApproval({
      sessionId: 'sess-err',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: {},
    });

    vi.spyOn(store, 'resolveApproval').mockImplementation(() => {
      throw new Error('db failure');
    });

    const count = queue.cancelSessionApprovals('sess-err');
    expect(count).toBe(1);
    expect(queue.getPendingCount()).toBe(0);
    expect(errorSpy).toHaveBeenCalledTimes(2);

    await expect(waitPromise).resolves.toEqual({
      approvalId: UUID_1,
      status: 'rejected',
      decision: 'deny',
      reason: 'Session archived',
    });
  });
});
