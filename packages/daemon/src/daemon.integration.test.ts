import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  AGY_DECK_SESSION_ID_ENV,
  API_ROUTES,
  type WsEvent,
  apiErrorResponseSchema,
  approvalCreatedEventSchema,
  approvalDecideResponseSchema,
  approvalResolvedEventSchema,
  approvalWaitResponseSchema,
  createSessionResponseSchema,
  debugMockResponseSchema,
  getApprovalDecidePath,
  getSessionArchivePath,
  getSessionDiffPath,
  getSessionHandoffPath,
  getSessionReplyPath,
  getSessionsResponseSchema,
  ingestStatusResponseSchema,
  initStateEventSchema,
  sessionArchiveResponseSchema,
  sessionDiffResponseSchema,
  sessionHandoffResponseSchema,
  sessionReplyResponseSchema,
  sessionUpsertEventSchema,
  wsEventSchema,
} from '@agy-deck/shared';
import { type CommandRunner } from './command-runner.js';
import { DaemonDatabase } from './db.js';
import { type DaemonServer, createDaemonServer } from './server.js';
import { type SessionLauncher } from './session-launcher.js';
import { DaemonStore } from './store.js';

interface TestContext {
  tempDirs: string[];
  servers: DaemonServer[];
  sockets: WebSocket[];
}

const ctx: TestContext = {
  tempDirs: [],
  servers: [],
  sockets: [],
};

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-daemon-int-'));
  ctx.tempDirs.push(dir);
  return dir;
}

function connectWs(wsUrl: string): {
  ws: WebSocket;
  nextEvent: (predicate?: (event: WsEvent) => boolean) => Promise<WsEvent>;
} {
  const queue: WsEvent[] = [];
  const waiters: Array<{
    predicate: (event: WsEvent) => boolean;
    resolve: (event: WsEvent) => void;
    reject: (error: Error) => void;
  }> = [];

  const ws = new WebSocket(wsUrl);
  ctx.sockets.push(ws);

  ws.on('message', (data) => {
    const rawText = Buffer.isBuffer(data)
      ? data.toString('utf8')
      : Array.isArray(data)
        ? Buffer.concat(data).toString('utf8')
        : Buffer.from(data).toString('utf8');
    const parsed = wsEventSchema.parse(JSON.parse(rawText));
    const waiterIdx = waiters.findIndex((waiter) => waiter.predicate(parsed));
    if (waiterIdx !== -1) {
      const [waiter] = waiters.splice(waiterIdx, 1);
      waiter?.resolve(parsed);
      return;
    }
    queue.push(parsed);
  });

  ws.on('error', (error) => {
    for (const waiter of waiters.splice(0)) {
      waiter.reject(error);
    }
  });

  const nextEvent = (
    predicate: (event: WsEvent) => boolean = () => true,
  ): Promise<WsEvent> => {
    const queuedIdx = queue.findIndex(predicate);
    if (queuedIdx !== -1) {
      const [event] = queue.splice(queuedIdx, 1);
      if (event) {
        return Promise.resolve(event);
      }
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Timed out waiting for WebSocket event'));
      }, 5_000);
      waiters.push({
        predicate,
        resolve: (event) => {
          clearTimeout(timer);
          resolve(event);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  };

  return { ws, nextEvent };
}

afterEach(async () => {
  for (const ws of ctx.sockets.splice(0)) {
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      ws.terminate();
    }
  }
  for (const server of ctx.servers.splice(0)) {
    await server.stop();
  }
  for (const dir of ctx.tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('daemon integration', () => {
  it('ingests status, persists to SQLite, and broadcasts SESSION_UPSERT', async () => {
    const dir = createTempDir();
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
    });
    ctx.servers.push(server);

    const info = await server.start();
    const { nextEvent } = connectWs(info.wsUrl);

    const initEvent = await nextEvent((e) => e.type === 'INIT_STATE');
    expect(initStateEventSchema.parse(initEvent).payload).toEqual({
      sessions: [],
      approvals: [],
    });

    const ingestRes = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'session-1',
        cwd: '/workspace/acme-api',
        title: 'Acme API',
        status: 'running',
        currentAction: 'Running vitest',
        contextUsagePct: 42,
        dirtyFiles: ['src/app.ts'],
      }),
    });

    expect(ingestRes.status).toBe(200);
    const ingestBody = ingestStatusResponseSchema.parse(await ingestRes.json());
    expect(ingestBody.session.id).toBe('session-1');

    const upsertEvent = await nextEvent(
      (e) => e.type === 'SESSION_UPSERT' && e.payload.id === 'session-1',
    );
    expect(sessionUpsertEventSchema.parse(upsertEvent).payload).toEqual(
      ingestBody.session,
    );

    const listRes = await fetch(`${info.baseUrl}${API_ROUTES.sessions}`);
    expect(listRes.status).toBe(200);
    const listBody = getSessionsResponseSchema.parse(await listRes.json());
    expect(listBody.sessions).toHaveLength(1);
    expect(listBody.sessions[0]?.id).toBe('session-1');
  });

  it('validates HTTP payloads and rejects non-/ws WebSocket upgrades', async () => {
    const dir = createTempDir();
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
    });
    ctx.servers.push(server);

    const info = await server.start();

    const badJsonRes = await fetch(
      `${info.baseUrl}${API_ROUTES.ingestStatus}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid',
      },
    );
    expect(badJsonRes.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await badJsonRes.json()).code).toBe(
      'INVALID_JSON',
    );

    const invalidPayloadRes = await fetch(
      `${info.baseUrl}${API_ROUTES.ingestStatus}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: '   ', cwd: '' }),
      },
    );
    expect(invalidPayloadRes.status).toBe(400);
    expect(
      apiErrorResponseSchema.parse(await invalidPayloadRes.json()).code,
    ).toBe('VALIDATION_ERROR');

    const missingArchiveRes = await fetch(
      `${info.baseUrl}${getSessionArchivePath('does-not-exist')}`,
      { method: 'POST' },
    );
    expect(missingArchiveRes.status).toBe(404);
    expect(
      apiErrorResponseSchema.parse(await missingArchiveRes.json()).code,
    ).toBe('SESSION_NOT_FOUND');

    const badWsUrl = info.wsUrl.replace(/\/ws$/, '/invalid-ws');
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(badWsUrl);
        ws.on('open', () => {
          ws.terminate();
          reject(new Error('Expected non-/ws upgrade to fail'));
        });
        ws.on('unexpected-response', () => {
          resolve();
        });
        ws.on('error', () => {
          resolve();
        });
      }),
    ).resolves.toBeUndefined();
  });

  it('archives sessions and clears conflict links on peers', async () => {
    const dir = createTempDir();
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
    });
    ctx.servers.push(server);

    const info = await server.start();
    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((e) => e.type === 'INIT_STATE');

    const mockRes = await fetch(`${info.baseUrl}${API_ROUTES.debugMock}`, {
      method: 'POST',
    });
    expect(mockRes.status).toBe(200);

    const archiveRes = await fetch(
      `${info.baseUrl}${getSessionArchivePath('mock-session-auth')}`,
      { method: 'POST' },
    );
    expect(archiveRes.status).toBe(200);
    const archived = sessionArchiveResponseSchema.parse(
      await archiveRes.json(),
    );
    expect(archived.session.status).toBe('archived');
    expect(archived.session.conflictWithSessionIds).toEqual([]);

    const peerUpdate = await nextEvent(
      (e) =>
        e.type === 'SESSION_UPSERT' &&
        e.payload.id === 'mock-session-billing' &&
        e.payload.conflictWithSessionIds.length === 0,
    );
    expect(peerUpdate.type).toBe('SESSION_UPSERT');

    const listRes = await fetch(`${info.baseUrl}${API_ROUTES.sessions}`);
    const listBody = getSessionsResponseSchema.parse(await listRes.json());
    const billing = listBody.sessions.find(
      (s) => s.id === 'mock-session-billing',
    );
    expect(billing?.conflictWithSessionIds).toEqual([]);
  });

  it('downgrades stale running sessions after 15s while keeping blocked', async () => {
    const dir = createTempDir();
    let currentTime = 100_000;
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
      heartbeatIdleTimeoutMs: 15_000,
      watchdogIntervalMs: 50,
      now: () => currentTime,
    });
    ctx.servers.push(server);

    const info = await server.start();
    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((e) => e.type === 'INIT_STATE');

    await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'runner-1',
        cwd: '/workspace/runner',
        status: 'running',
      }),
    });

    await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'blocker-1',
        cwd: '/workspace/blocker',
        status: 'blocked',
      }),
    });

    // Advance 10s and send fresh heartbeat on runner-1 -> should stay running.
    currentTime += 10_000;
    await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'runner-1',
        cwd: '/workspace/runner',
        currentAction: 'Still working',
      }),
    });

    // Fresh heartbeat with omitted status on blocked session stays blocked.
    await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'blocker-1',
        cwd: '/workspace/blocker',
      }),
    });
    expect(server.store.getSession('blocker-1')?.status).toBe('blocked');

    // Advance 15s without heartbeat -> runner-1 becomes idle,
    // blocker-1 stays blocked.
    currentTime += 15_000;

    const idleEvent = await nextEvent(
      (e) =>
        e.type === 'SESSION_UPSERT' &&
        e.payload.id === 'runner-1' &&
        e.payload.status === 'idle',
    );
    expect(idleEvent.type).toBe('SESSION_UPSERT');
    expect(server.store.getSession('blocker-1')?.status).toBe('blocked');

    // Fresh heartbeat on idle session restores running.
    currentTime += 1_000;
    const resumeRes = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'runner-1',
        cwd: '/workspace/runner',
      }),
    });
    const resumed = ingestStatusResponseSchema.parse(await resumeRes.json());
    expect(resumed.session.status).toBe('running');
  });

  it('recovers sessions and lineage on restart and enriches from projects.json', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'daemon.db');
    const projectsCachePath = path.join(dir, 'projects.json');
    const repoDir = path.join(dir, 'acme-api');
    const workerDir = path.join(repoDir, 'packages', 'worker');
    fs.mkdirSync(workerDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    const canonicalRepo = fs.realpathSync(repoDir);
    const canonicalWorker = fs.realpathSync(workerDir);

    const server1 = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      projectsCachePath: path.join(dir, 'missing.json'),
    });
    ctx.servers.push(server1);
    const info1 = await server1.start();

    await fetch(`${info1.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'parent-session',
        cwd: canonicalRepo,
        title: '',
        status: 'running',
      }),
    });

    await fetch(`${info1.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'child-session',
        cwd: canonicalWorker,
        title: 'Worker Handoff',
        parentSessionId: 'parent-session',
        status: 'idle',
      }),
    });

    await server1.stop();

    fs.writeFileSync(
      projectsCachePath,
      JSON.stringify([
        {
          path: canonicalRepo,
          title: 'Acme Monorepo',
          repoRoot: canonicalRepo,
          branch: 'main',
        },
      ]),
      'utf8',
    );

    const server2 = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      projectsCachePath,
    });
    ctx.servers.push(server2);
    expect(server2.store.getSession('parent-session')?.repoRoot).toBe(
      canonicalRepo,
    );
    expect(server2.store.getSession('parent-session')?.branch).toBe('main');

    const info2 = await server2.start();

    const { nextEvent } = connectWs(info2.wsUrl);
    const initEvent = initStateEventSchema.parse(
      await nextEvent((e) => e.type === 'INIT_STATE'),
    );

    expect(initEvent.payload.sessions).toHaveLength(2);
    const parent = initEvent.payload.sessions.find(
      (s) => s.id === 'parent-session',
    );
    const child = initEvent.payload.sessions.find(
      (s) => s.id === 'child-session',
    );
    expect(parent?.repoRoot).toBe(canonicalRepo);
    expect(parent?.branch).toBe('main');
    expect(child?.parentSessionId).toBe('parent-session');
    expect(child?.repoRoot).toBe(canonicalRepo);
  });

  it('seeds deterministic mock data idempotently and broadcasts WS events', async () => {
    const dir = createTempDir();
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing.json'),
    });
    ctx.servers.push(server);

    const info = await server.start();
    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((e) => e.type === 'INIT_STATE');

    const res1 = await fetch(`${info.baseUrl}${API_ROUTES.debugMock}`, {
      method: 'POST',
    });
    expect(res1.status).toBe(200);
    const body1 = debugMockResponseSchema.parse(await res1.json());
    expect(body1.sessions).toHaveLength(3);
    expect(body1.approvals).toHaveLength(1);

    const approvalEvent = await nextEvent((e) => e.type === 'APPROVAL_CREATED');
    expect(approvalEvent.type).toBe('APPROVAL_CREATED');

    const res2 = await fetch(`${info.baseUrl}${API_ROUTES.debugMock}`, {
      method: 'POST',
    });
    expect(res2.status).toBe(200);
    debugMockResponseSchema.parse(await res2.json());

    const snapshotRes = await fetch(`${info.baseUrl}${API_ROUTES.sessions}`);
    const snapshot = getSessionsResponseSchema.parse(await snapshotRes.json());
    expect(snapshot.sessions).toHaveLength(3);
    expect(snapshot.approvals).toHaveLength(1);
  });

  it('rejects non-loopback Origin headers on HTTP and WS requests', async () => {
    const dir = createTempDir();
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
    });
    ctx.servers.push(server);

    const info = await server.start();

    const evilPost = await fetch(`${info.baseUrl}${API_ROUTES.debugMock}`, {
      method: 'POST',
      headers: { Origin: 'https://evil.com' },
    });
    expect(evilPost.status).toBe(403);
    expect(apiErrorResponseSchema.parse(await evilPost.json()).code).toBe(
      'FORBIDDEN',
    );
    expect(server.store.getSnapshot().sessions).toHaveLength(0);

    const loopbackPost = await fetch(
      `${info.baseUrl}${API_ROUTES.ingestStatus}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://[::1]:5173',
        },
        body: JSON.stringify({
          id: 'loopback-ok',
          cwd: '/workspace/loopback',
        }),
      },
    );
    expect(loopbackPost.status).toBe(200);

    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(info.wsUrl, {
          headers: { Origin: 'https://evil.com' },
        });
        ws.on('open', () => {
          ws.terminate();
          reject(new Error('Expected non-loopback WS Origin to fail'));
        });
        ws.on('unexpected-response', (_req, res) => {
          expect(res.statusCode).toBe(403);
          resolve();
        });
        ws.on('error', () => {
          resolve();
        });
      }),
    ).resolves.toBeUndefined();

    const allowedWs = new WebSocket(info.wsUrl, {
      headers: { Origin: 'http://localhost:3000' },
    });
    ctx.sockets.push(allowedWs);
    await new Promise<void>((resolve, reject) => {
      allowedWs.once('message', (data) => {
        const raw = Buffer.isBuffer(data)
          ? data.toString('utf8')
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.from(data).toString('utf8');
        const parsed = initStateEventSchema.parse(JSON.parse(raw));
        expect(parsed.payload.sessions).toHaveLength(1);
        resolve();
      });
      allowedWs.once('error', reject);
    });
  });

  it('hardens watchdog and ingestStatus against skewed or out-of-order updatedAt', async () => {
    const dir = createTempDir();
    let currentNow = 1_700_000_005_000;
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
      heartbeatIdleTimeoutMs: 15_000,
      watchdogIntervalMs: 25,
      now: () => currentNow,
    });
    ctx.servers.push(server);

    const info = await server.start();
    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((e) => e.type === 'INIT_STATE');

    // 1. Seconds-unit updatedAt stays running on initial watchdog ticks.
    const secRes = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'int-sec',
        cwd: '/workspace/sec',
        status: 'running',
        currentAction: 'Active',
        updatedAt: 1_700_000_000,
      }),
    });
    expect(secRes.status).toBe(200);
    const secBody = ingestStatusResponseSchema.parse(await secRes.json());
    expect(secBody.session.updatedAt).toBe(currentNow);
    await nextEvent(
      (e) => e.type === 'SESSION_UPSERT' && e.payload.id === 'int-sec',
    );

    // 2. Future-skewed updatedAt also uses daemon receipt time.
    const futRes = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'int-future',
        cwd: '/workspace/future',
        status: 'running',
        currentAction: 'Newer action',
        updatedAt: currentNow + 600_000,
      }),
    });
    expect(futRes.status).toBe(200);
    const futBody = ingestStatusResponseSchema.parse(await futRes.json());
    expect(futBody.session.updatedAt).toBe(currentNow);
    await nextEvent(
      (e) => e.type === 'SESSION_UPSERT' && e.payload.id === 'int-future',
    );

    // 3. Out-of-order ingest returns 200 with existing session and no WS event.
    const oooRes = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'int-future',
        cwd: '/workspace/future',
        status: 'blocked',
        currentAction: 'Stale action',
        updatedAt: currentNow - 10_000,
      }),
    });
    expect(oooRes.status).toBe(200);
    const oooBody = ingestStatusResponseSchema.parse(await oooRes.json());
    expect(oooBody.session.currentAction).toBe('Newer action');
    expect(oooBody.session.status).toBe('running');

    // Advance 1s: both sessions remain running.
    currentNow += 1_000;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(server.store.getSession('int-sec')?.status).toBe('running');
    expect(server.store.getSession('int-future')?.status).toBe('running');

    // Advance past 15s idleTimeoutMs: watchdog downgrades both and broadcasts.
    currentNow += 14_000;
    const secIdle = await nextEvent(
      (e) =>
        e.type === 'SESSION_UPSERT' &&
        e.payload.id === 'int-sec' &&
        e.payload.status === 'idle',
    );
    expect(sessionUpsertEventSchema.parse(secIdle).payload.status).toBe('idle');

    const futIdle = await nextEvent(
      (e) =>
        e.type === 'SESSION_UPSERT' &&
        e.payload.id === 'int-future' &&
        e.payload.status === 'idle',
    );
    expect(sessionUpsertEventSchema.parse(futIdle).payload.status).toBe('idle');
  });

  it('normalizes outer whitespace on session IDs across ingest, list, and archive', async () => {
    const dir = createTempDir();
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
    });
    ctx.servers.push(server);

    const info = await server.start();
    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((e) => e.type === 'INIT_STATE');

    const ingestRes = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: '  sess-trim-1  ',
        parentSessionId: '  parent-trim-1  ',
        cwd: '/workspace/app',
      }),
    });
    expect(ingestRes.status).toBe(200);
    const ingestBody = ingestStatusResponseSchema.parse(await ingestRes.json());
    expect(ingestBody.session.id).toBe('sess-trim-1');
    expect(ingestBody.session.parentSessionId).toBe('parent-trim-1');

    const upsertEvent = sessionUpsertEventSchema.parse(
      await nextEvent(
        (e) => e.type === 'SESSION_UPSERT' && e.payload.id === 'sess-trim-1',
      ),
    );
    expect(upsertEvent.payload.parentSessionId).toBe('parent-trim-1');

    const listRes = await fetch(`${info.baseUrl}${API_ROUTES.sessions}`);
    const listBody = getSessionsResponseSchema.parse(await listRes.json());
    expect(listBody.sessions.map((s) => s.id)).toEqual(['sess-trim-1']);

    const archiveViaCanonical = await fetch(
      `${info.baseUrl}${getSessionArchivePath(ingestBody.session.id)}`,
      { method: 'POST' },
    );
    expect(archiveViaCanonical.status).toBe(200);
    expect(
      sessionArchiveResponseSchema.parse(await archiveViaCanonical.json())
        .session.status,
    ).toBe('archived');

    // Also verify archiving via URL-encoded padded ID and padded route builder.
    await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'sess-trim-2',
        cwd: '/workspace/app-2',
      }),
    });
    const archiveViaEncoded = await fetch(
      `${info.baseUrl}/api/sessions/%20%20sess-trim-2%20%20/archive`,
      { method: 'POST' },
    );
    expect(archiveViaEncoded.status).toBe(200);
    expect(
      sessionArchiveResponseSchema.parse(await archiveViaEncoded.json()).session
        .id,
    ).toBe('sess-trim-2');

    expect(getSessionArchivePath('  sess-trim-2  ')).toBe(
      '/api/sessions/sess-trim-2/archive',
    );

    const badArchiveRes = await fetch(
      `${info.baseUrl}/api/sessions/%20%20/archive`,
      { method: 'POST' },
    );
    expect(badArchiveRes.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await badArchiveRes.json()).code).toBe(
      'VALIDATION_ERROR',
    );
  });

  it('normalizes direct DaemonStore calls and keeps newest row on legacy hydration', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'daemon.db');
    const db = new DaemonDatabase(dbPath);
    const store = new DaemonStore({ db, now: () => 5_000 });

    store.ingestStatus({
      id: 'sess-1',
      cwd: '/workspace/app',
      title: 'Blocked Title',
      status: 'blocked',
    });

    // Direct call with padded ID must hit existing 'sess-1' and preserve state.
    const updated = store.ingestStatus({
      id: '  sess-1  ',
      cwd: '/workspace/app',
    });
    expect(updated.id).toBe('sess-1');
    expect(updated.status).toBe('blocked');
    expect(updated.title).toBe('Blocked Title');
    expect(store.getSession('  sess-1  ')?.id).toBe('sess-1');

    // Peer with conflictWithSessionIds pointing to 'sess-1'
    db.upsertSession({
      id: 'peer-1',
      title: 'Peer',
      cwd: '/workspace/peer',
      isWorktree: false,
      status: 'running',
      currentAction: '',
      contextUsagePct: 0,
      dirtyFiles: [],
      conflictWithSessionIds: ['sess-1'],
      updatedAt: 5_100,
    });
    store.hydrate(path.join(dir, 'missing.json'));

    const archived = store.archiveSession('  sess-1  ');
    expect(archived?.status).toBe('archived');
    expect(store.getSession('peer-1')?.conflictWithSessionIds).toEqual([]);
    db.close();

    // Legacy SQLite DB containing older '  sess-1  ' and newer 'sess-1'.
    const rawDb = new Database(dbPath);
    rawDb
      .prepare(
        `INSERT OR REPLACE INTO sessions (
          id, title, cwd, is_worktree, status, current_action,
          context_usage_pct, dirty_files, conflict_with_session_ids, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        '  sess-1  ',
        'Legacy Older Title',
        '/workspace/app',
        0,
        'idle',
        '',
        0,
        '[]',
        '[]',
        1_000,
      );
    rawDb
      .prepare(
        `INSERT OR REPLACE INTO sessions (
          id, title, cwd, is_worktree, status, current_action,
          context_usage_pct, dirty_files, conflict_with_session_ids, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'sess-1',
        'Canonical Newer Title',
        '/workspace/app',
        0,
        'running',
        '',
        0,
        '[]',
        '[]',
        9_000,
      );
    rawDb.close();

    const reopenedDb = new DaemonDatabase(dbPath);
    const hydratedStore = new DaemonStore({ db: reopenedDb });
    hydratedStore.hydrate(path.join(dir, 'missing.json'));
    expect(hydratedStore.getSession('sess-1')?.title).toBe(
      'Canonical Newer Title',
    );
    reopenedDb.close();
  });

  it('probes real git worktrees, detects cross-session conflicts, and clears on archive/clean', async () => {
    const dir = createTempDir();
    const mainRepo = path.join(dir, 'main-repo');
    const worktreeRepo = path.join(dir, 'wt-feature');
    const nonGitDir = path.join(dir, 'plain-dir');
    fs.mkdirSync(mainRepo);
    fs.mkdirSync(nonGitDir);

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo, env: gitEnv });
    fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(mainRepo, 'src', 'shared.ts'),
      'export const v = 1;\n',
    );
    execFileSync('git', ['add', '.'], { cwd: mainRepo, env: gitEnv });
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: mainRepo,
      env: gitEnv,
    });
    execFileSync(
      'git',
      ['worktree', 'add', '-b', 'feat/conflict', worktreeRepo],
      { cwd: mainRepo, env: gitEnv },
    );

    // Dirty the same file in both main repo and linked worktree.
    fs.writeFileSync(
      path.join(mainRepo, 'src', 'shared.ts'),
      'export const v = 2;\n',
    );
    fs.writeFileSync(
      path.join(worktreeRepo, 'src', 'shared.ts'),
      'export const v = 3;\n',
    );

    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
      gitProbeIntervalMs: 50,
      gitProbeDebounceMs: 10,
    });
    ctx.servers.push(server);
    const info = await server.start();

    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    // Ingest sessions for main repo, linked worktree, and non-Git dir.
    for (const payload of [
      { id: 'sess-main', cwd: mainRepo },
      { id: 'sess-wt', cwd: worktreeRepo },
      { id: 'sess-plain', cwd: nonGitDir },
    ]) {
      const res = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(200);
    }

    // Wait for WS updates reflecting cross-worktree conflict on both sessions.
    await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' &&
        event.payload.id === 'sess-main' &&
        event.payload.conflictWithSessionIds.includes('sess-wt'),
    );
    await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' &&
        event.payload.id === 'sess-wt' &&
        event.payload.conflictWithSessionIds.includes('sess-main'),
    );

    const canonicalMain = fs.realpathSync(mainRepo);
    const mainSession = server.store.getSession('sess-main');
    const wtSession = server.store.getSession('sess-wt');
    const plainSession = server.store.getSession('sess-plain');

    expect(mainSession?.repoRoot).toBe(canonicalMain);
    expect(mainSession?.isWorktree).toBe(false);
    expect(mainSession?.dirtyFiles).toEqual(['src/shared.ts']);
    expect(wtSession?.repoRoot).toBe(canonicalMain);
    expect(wtSession?.isWorktree).toBe(true);
    expect(wtSession?.branch).toBe('feat/conflict');
    expect(wtSession?.dirtyFiles).toEqual(['src/shared.ts']);
    expect(plainSession?.repoRoot).toBeUndefined();
    expect(plainSession?.isWorktree).toBe(false);
    expect(plainSession?.dirtyFiles).toEqual([]);

    // Reverting dirty file in worktree clears conflict on next probe tick.
    fs.writeFileSync(
      path.join(worktreeRepo, 'src', 'shared.ts'),
      'export const v = 1;\n',
    );

    // Wait for sess-wt to be probed clean (repoRoot set, dirtyFiles empty).
    await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' &&
        event.payload.id === 'sess-wt' &&
        event.payload.repoRoot !== undefined &&
        event.payload.dirtyFiles.length === 0 &&
        event.payload.conflictWithSessionIds.length === 0,
    );
    expect(
      server.store.getSession('sess-main')?.conflictWithSessionIds,
    ).toEqual([]);
    expect(server.store.getSession('sess-wt')?.conflictWithSessionIds).toEqual(
      [],
    );

    // Re-dirty worktree file, verify conflict returns, then archive sess-wt.
    fs.writeFileSync(
      path.join(worktreeRepo, 'src', 'shared.ts'),
      'export const v = 4;\n',
    );
    await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' &&
        event.payload.id === 'sess-main' &&
        event.payload.conflictWithSessionIds.includes('sess-wt'),
    );

    const archiveRes = await fetch(
      `${info.baseUrl}${getSessionArchivePath('sess-wt')}`,
      { method: 'POST' },
    );
    expect(archiveRes.status).toBe(200);

    await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' &&
        event.payload.id === 'sess-wt' &&
        event.payload.status === 'archived',
    );
    expect(
      server.store.getSession('sess-main')?.conflictWithSessionIds,
    ).toEqual([]);
  });

  it('suspends POST /api/approvals/wait and resolves on allow under 100ms', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'daemon.db');
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      projectsCachePath: path.join(dir, 'missing.json'),
    });
    ctx.servers.push(server);
    const info = await server.start();

    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    const waitFetch = fetch(`${info.baseUrl}${API_ROUTES.approvalsWait}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-allow',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: { command: 'pnpm test' },
      }),
    });

    const sessionBlocked = sessionUpsertEventSchema.parse(
      await nextEvent(
        (event) =>
          event.type === 'SESSION_UPSERT' &&
          event.payload.id === 'sess-allow' &&
          event.payload.status === 'blocked',
      ),
    );
    expect(sessionBlocked.payload.currentAction).toBe(
      'Waiting for approval: run_command',
    );

    const created = approvalCreatedEventSchema.parse(
      await nextEvent((event) => event.type === 'APPROVAL_CREATED'),
    );
    const approvalId = created.payload.id;
    expect(server.approvalQueue.getPendingCount()).toBe(1);

    const startedAt = Date.now();
    const decideRes = await fetch(
      `${info.baseUrl}${getApprovalDecidePath(approvalId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      },
    );
    expect(decideRes.status).toBe(200);
    const decideBody = approvalDecideResponseSchema.parse(
      await decideRes.json(),
    );
    expect(decideBody.approval.status).toBe('approved');

    const waitRes = await waitFetch;
    const elapsedMs = Date.now() - startedAt;
    expect(waitRes.status).toBe(200);
    expect(elapsedMs).toBeLessThan(100);
    const waitBody = approvalWaitResponseSchema.parse(await waitRes.json());
    expect(waitBody).toEqual({
      approvalId,
      status: 'approved',
      decision: 'allow',
    });

    const resolvedEvent = approvalResolvedEventSchema.parse(
      await nextEvent(
        (event) =>
          event.type === 'APPROVAL_RESOLVED' && event.payload.id === approvalId,
      ),
    );
    expect(resolvedEvent.payload.status).toBe('approved');

    const sessionRunning = sessionUpsertEventSchema.parse(
      await nextEvent(
        (event) =>
          event.type === 'SESSION_UPSERT' &&
          event.payload.id === 'sess-allow' &&
          event.payload.status === 'running',
      ),
    );
    expect(sessionRunning.payload.status).toBe('running');
    expect(server.approvalQueue.getPendingCount()).toBe(0);

    await server.stop();
    ctx.servers.pop();

    const reopenedDb = new DaemonDatabase(dbPath);
    const persisted = reopenedDb
      .listApprovals()
      .find((item) => item.id === approvalId);
    expect(persisted?.status).toBe('approved');
    reopenedDb.close();
  });

  it('handles deny with reason, duplicate decide 409, and missing UUID 404', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'daemon.db');
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      projectsCachePath: path.join(dir, 'missing.json'),
    });
    ctx.servers.push(server);
    const info = await server.start();

    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    const waitFetch = fetch(`${info.baseUrl}${API_ROUTES.approvalsWait}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-deny',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: { command: 'rm -rf /' },
      }),
    });

    const created = approvalCreatedEventSchema.parse(
      await nextEvent((event) => event.type === 'APPROVAL_CREATED'),
    );
    const approvalId = created.payload.id;

    const decideRes = await fetch(
      `${info.baseUrl}${getApprovalDecidePath(approvalId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'deny',
          reason: 'Dangerous command',
        }),
      },
    );
    expect(decideRes.status).toBe(200);

    const waitBody = approvalWaitResponseSchema.parse(
      await (await waitFetch).json(),
    );
    expect(waitBody).toEqual({
      approvalId,
      status: 'rejected',
      decision: 'deny',
      reason: 'Dangerous command',
    });

    const duplicateRes = await fetch(
      `${info.baseUrl}${getApprovalDecidePath(approvalId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      },
    );
    expect(duplicateRes.status).toBe(409);
    expect(apiErrorResponseSchema.parse(await duplicateRes.json()).code).toBe(
      'CONFLICT',
    );

    const missingId = '99999999-9999-4999-8999-999999999999';
    const missingRes = await fetch(
      `${info.baseUrl}${getApprovalDecidePath(missingId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      },
    );
    expect(missingRes.status).toBe(404);
    expect(apiErrorResponseSchema.parse(await missingRes.json()).code).toBe(
      'NOT_FOUND',
    );

    await server.stop();
    ctx.servers.pop();

    const reopenedDb = new DaemonDatabase(dbPath);
    const persisted = reopenedDb
      .listApprovals()
      .find((item) => item.id === approvalId);
    expect(persisted?.status).toBe('rejected');
    expect(persisted?.reason).toBe('Dangerous command');
    reopenedDb.close();
  });

  it('expires timed-out approval waits and rejects late decide with 409', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'daemon.db');
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      projectsCachePath: path.join(dir, 'missing.json'),
    });
    ctx.servers.push(server);
    const info = await server.start();

    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    const waitRes = await fetch(`${info.baseUrl}${API_ROUTES.approvalsWait}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-timeout',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: { command: 'sleep 1' },
        timeoutMs: 50,
      }),
    });

    expect(waitRes.status).toBe(200);
    const waitBody = approvalWaitResponseSchema.parse(await waitRes.json());
    expect(waitBody.status).toBe('timeout');
    expect(waitBody.decision).toBe('deny');
    expect(waitBody.reason).toBe('Approval timed out');

    const resolvedEvent = approvalResolvedEventSchema.parse(
      await nextEvent(
        (event) =>
          event.type === 'APPROVAL_RESOLVED' &&
          event.payload.id === waitBody.approvalId,
      ),
    );
    expect(resolvedEvent.payload.status).toBe('timeout');
    expect(server.store.getSession('sess-timeout')?.status).toBe('running');
    expect(server.approvalQueue.getPendingCount()).toBe(0);

    const lateDecide = await fetch(
      `${info.baseUrl}${getApprovalDecidePath(waitBody.approvalId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      },
    );
    expect(lateDecide.status).toBe(409);

    await server.stop();
    ctx.servers.pop();

    const reopenedDb = new DaemonDatabase(dbPath);
    const persisted = reopenedDb
      .listApprovals()
      .find((item) => item.id === waitBody.approvalId);
    expect(persisted?.status).toBe('timeout');
    reopenedDb.close();
  });

  it('cleans up pending approval when HTTP client disconnects', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'daemon.db');
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      projectsCachePath: path.join(dir, 'missing.json'),
    });
    ctx.servers.push(server);
    const info = await server.start();

    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    const controller = new AbortController();
    const waitFetch = fetch(`${info.baseUrl}${API_ROUTES.approvalsWait}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-disconnect',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: { command: 'sleep 10' },
      }),
      signal: controller.signal,
    }).catch(() => undefined);

    const created = approvalCreatedEventSchema.parse(
      await nextEvent((event) => event.type === 'APPROVAL_CREATED'),
    );
    expect(server.approvalQueue.getPendingCount()).toBe(1);

    controller.abort();
    await waitFetch;

    const resolved = approvalResolvedEventSchema.parse(
      await nextEvent(
        (event) =>
          event.type === 'APPROVAL_RESOLVED' &&
          event.payload.id === created.payload.id,
      ),
    );
    expect(resolved.payload.status).toBe('timeout');
    expect(server.store.getSession('sess-disconnect')?.status).toBe('running');
    expect(server.approvalQueue.getPendingCount()).toBe(0);

    await server.stop();
    ctx.servers.pop();

    const reopenedDb = new DaemonDatabase(dbPath);
    const persisted = reopenedDb
      .listApprovals()
      .find((item) => item.id === created.payload.id);
    expect(persisted?.status).toBe('timeout');
    reopenedDb.close();
  });

  it('resolves in-flight waits cleanly on server.stop()', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'daemon.db');
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      projectsCachePath: path.join(dir, 'missing.json'),
    });
    ctx.servers.push(server);
    const info = await server.start();

    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    const waitFetch = fetch(`${info.baseUrl}${API_ROUTES.approvalsWait}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-shutdown',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: { command: 'pnpm build' },
      }),
    });

    const created = approvalCreatedEventSchema.parse(
      await nextEvent((event) => event.type === 'APPROVAL_CREATED'),
    );

    const stopStartedAt = Date.now();
    await server.stop();
    const stopElapsedMs = Date.now() - stopStartedAt;
    ctx.servers.pop();

    expect(stopElapsedMs).toBeLessThan(1_500);
    expect(server.approvalQueue.getPendingCount()).toBe(0);

    const waitRes = await waitFetch;
    expect(waitRes.status).toBe(200);
    const waitBody = approvalWaitResponseSchema.parse(await waitRes.json());
    expect(waitBody).toEqual({
      approvalId: created.payload.id,
      status: 'timeout',
      decision: 'deny',
      reason: 'Daemon shutting down',
    });

    const reopenedDb = new DaemonDatabase(dbPath);
    const persisted = reopenedDb
      .listApprovals()
      .find((item) => item.id === created.payload.id);
    expect(persisted?.status).toBe('timeout');
    reopenedDb.close();
  });

  it('keeps session blocked across concurrent approvals until all resolve', async () => {
    const dir = createTempDir();
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing.json'),
    });
    ctx.servers.push(server);
    const info = await server.start();

    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    const wait1 = fetch(`${info.baseUrl}${API_ROUTES.approvalsWait}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-concurrent',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: { command: 'echo 1' },
      }),
    });
    const created1 = approvalCreatedEventSchema.parse(
      await nextEvent((event) => event.type === 'APPROVAL_CREATED'),
    );

    const wait2 = fetch(`${info.baseUrl}${API_ROUTES.approvalsWait}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-concurrent',
        cwd: '/workspace/app',
        toolName: 'write_file',
        toolInput: { path: 'x.ts' },
      }),
    });
    const created2 = approvalCreatedEventSchema.parse(
      await nextEvent(
        (event) =>
          event.type === 'APPROVAL_CREATED' &&
          event.payload.id !== created1.payload.id,
      ),
    );

    expect(server.approvalQueue.getPendingCount()).toBe(2);

    await fetch(
      `${info.baseUrl}${getApprovalDecidePath(created1.payload.id)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      },
    );
    await wait1;
    expect(server.store.getSession('sess-concurrent')?.status).toBe('blocked');

    await fetch(
      `${info.baseUrl}${getApprovalDecidePath(created2.payload.id)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      },
    );
    await wait2;
    expect(server.store.getSession('sess-concurrent')?.status).toBe('running');
  });

  it('expires orphaned pending approvals in SQLite on server restart', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'daemon.db');
    const missingCache = path.join(dir, 'missing.json');
    const orphanId = '44444444-4444-4444-8444-444444444444';

    const seedDb = new DaemonDatabase(dbPath);
    const seedStore = new DaemonStore({ db: seedDb, now: () => 5_000 });
    seedStore.createPendingApproval({
      id: orphanId,
      sessionId: 'sess-crash',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: { command: 'pnpm test' },
    });
    expect(seedStore.getSession('sess-crash')?.status).toBe('blocked');
    seedDb.close();

    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      projectsCachePath: missingCache,
    });
    ctx.servers.push(server);
    const info = await server.start();

    const sessionsRes = await fetch(`${info.baseUrl}${API_ROUTES.sessions}`);
    expect(sessionsRes.status).toBe(200);
    const snapshot = getSessionsResponseSchema.parse(await sessionsRes.json());

    const expiredApproval = snapshot.approvals.find(
      (item) => item.id === orphanId,
    );
    expect(expiredApproval?.status).toBe('timeout');
    expect(expiredApproval?.reason).toBe('Daemon restarted');

    const unblockedSession = snapshot.sessions.find(
      (item) => item.id === 'sess-crash',
    );
    expect(unblockedSession?.status).toBe('running');

    await server.stop();
    ctx.servers.pop();

    const reopenedDb = new DaemonDatabase(dbPath);
    const persisted = reopenedDb
      .listApprovals()
      .find((item) => item.id === orphanId);
    expect(persisted?.status).toBe('timeout');
    expect(persisted?.reason).toBe('Daemon restarted');
    reopenedDb.close();
  });

  it('probes hydrated sessions on start() and prunes worktrees on archive', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'daemon.db');
    const missingCache = path.join(dir, 'missing.json');
    const repoDir = path.join(dir, 'live-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-m',
        'init',
      ],
      { cwd: repoDir },
    );
    fs.writeFileSync(path.join(repoDir, 'dirty.ts'), 'export const x = 1;\n');
    const canonicalRepo = fs.realpathSync(repoDir);

    const seedDb = new DaemonDatabase(dbPath);
    const seedStore = new DaemonStore({ db: seedDb, now: () => 5_000 });
    seedStore.ingestStatus({
      id: 'sess-hydrated',
      cwd: canonicalRepo,
      status: 'running',
    });
    seedDb.close();

    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      projectsCachePath: missingCache,
      gitProbeIntervalMs: 60_000,
    });
    ctx.servers.push(server);
    const info = await server.start();

    expect(server.gitProbeScheduler).toBeDefined();

    // Poll briefly for the startup fire-and-forget probeAll() to finish.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const s = server.store.getSession('sess-hydrated');
      if (s?.dirtyFiles.includes('dirty.ts')) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const probed = server.store.getSession('sess-hydrated');
    expect(probed?.dirtyFiles).toEqual(['dirty.ts']);
    expect(probed?.branch).toBe('main');
    expect(probed?.repoRoot).toBe(canonicalRepo);
    expect(server.gitProbeScheduler.getWorktrees(canonicalRepo)).toHaveLength(
      1,
    );

    const archiveRes = await fetch(
      `${info.baseUrl}${getSessionArchivePath('sess-hydrated')}`,
      { method: 'POST' },
    );
    expect(archiveRes.status).toBe(200);
    sessionArchiveResponseSchema.parse(await archiveRes.json());

    expect(server.gitProbeScheduler.getWorktrees(canonicalRepo)).toEqual([]);
    expect(server.gitProbeScheduler.getAllWorktrees().size).toBe(0);
  });

  it('preserves probed repoRoot on worktree heartbeats during real Git probing', async () => {
    const dir = createTempDir();
    const mainRepo = path.join(dir, 'main-repo');
    const worktreeRepo = path.join(dir, 'wt-feature');
    fs.mkdirSync(mainRepo);

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo, env: gitEnv });
    fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(mainRepo, 'src', 'shared.ts'),
      'export const v = 1;\n',
    );
    execFileSync('git', ['add', '.'], { cwd: mainRepo, env: gitEnv });
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: mainRepo,
      env: gitEnv,
    });
    execFileSync('git', ['worktree', 'add', '-b', 'feat/wt', worktreeRepo], {
      cwd: mainRepo,
      env: gitEnv,
    });

    fs.writeFileSync(
      path.join(mainRepo, 'src', 'shared.ts'),
      'export const v = 2;\n',
    );
    fs.writeFileSync(
      path.join(worktreeRepo, 'src', 'shared.ts'),
      'export const v = 3;\n',
    );
    const canonicalMain = fs.realpathSync(mainRepo);

    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
      gitProbeIntervalMs: 50,
      gitProbeDebounceMs: 10,
    });
    ctx.servers.push(server);
    const info = await server.start();

    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    for (const payload of [
      { id: 'sess-main', cwd: mainRepo },
      { id: 'sess-wt', cwd: worktreeRepo },
    ]) {
      const res = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(200);
    }

    await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' &&
        event.payload.id === 'sess-wt' &&
        event.payload.conflictWithSessionIds.includes('sess-main'),
    );

    const hbRes = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'sess-wt',
        cwd: worktreeRepo,
        repoRoot: worktreeRepo,
        status: 'running',
      }),
    });
    expect(hbRes.status).toBe(200);
    const hbBody = ingestStatusResponseSchema.parse(await hbRes.json());
    expect(hbBody.session.repoRoot).toBe(canonicalMain);
    expect(hbBody.session.conflictWithSessionIds).toContain('sess-main');
    expect(
      server.store.getSession('sess-main')?.conflictWithSessionIds,
    ).toContain('sess-wt');
  });

  it('keeps session blocked on running heartbeat while /api/approvals/wait is suspended', async () => {
    const dir = createTempDir();
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
    });
    ctx.servers.push(server);
    const info = await server.start();

    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    const waitPromise = fetch(`${info.baseUrl}${API_ROUTES.approvalsWait}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-wait-hb',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: { command: 'pnpm test' },
      }),
    });

    const created = approvalCreatedEventSchema.parse(
      await nextEvent((event) => event.type === 'APPROVAL_CREATED'),
    );

    const hbRes = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'sess-wait-hb',
        cwd: '/workspace/app',
        status: 'running',
        contextUsagePct: 55,
      }),
    });
    expect(hbRes.status).toBe(200);
    const hbBody = ingestStatusResponseSchema.parse(await hbRes.json());
    expect(hbBody.session.status).toBe('blocked');
    expect(hbBody.session.contextUsagePct).toBe(55);

    const decideRes = await fetch(
      `${info.baseUrl}${getApprovalDecidePath(created.payload.id)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      },
    );
    expect(decideRes.status).toBe(200);
    const waitRes = await waitPromise;
    expect(waitRes.status).toBe(200);

    const resolvedSession = server.store.getSession('sess-wait-hb');
    expect(resolvedSession?.status).toBe('running');
    expect(resolvedSession?.currentAction).toBe(
      'Approval approved: run_command',
    );
  });

  it('triggers Git probe and restores conflicts when /api/approvals/wait creates or unarchives a session', async () => {
    const dir = createTempDir();
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(repoDir);

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv });
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'src', 'shared.ts'),
      'export const v = 1;\n',
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv });
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: repoDir,
      env: gitEnv,
    });
    fs.writeFileSync(
      path.join(repoDir, 'src', 'shared.ts'),
      'export const v = 2;\n',
    );
    const canonicalRepo = fs.realpathSync(repoDir);

    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
      gitProbeIntervalMs: 60_000,
      gitProbeDebounceMs: 10,
    });
    ctx.servers.push(server);
    const info = await server.start();

    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    // Open approval on brand-new session without prior /api/ingest/status.
    const wait1 = fetch(`${info.baseUrl}${API_ROUTES.approvalsWait}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-approval-git',
        cwd: repoDir,
        toolName: 'run_command',
        toolInput: { command: 'git status' },
      }),
    });
    const created1 = approvalCreatedEventSchema.parse(
      await nextEvent((event) => event.type === 'APPROVAL_CREATED'),
    );

    const probedEvent = sessionUpsertEventSchema.parse(
      await nextEvent(
        (event) =>
          event.type === 'SESSION_UPSERT' &&
          event.payload.id === 'sess-approval-git' &&
          event.payload.dirtyFiles.includes('src/shared.ts'),
      ),
    );
    expect(probedEvent.payload.repoRoot).toBe(canonicalRepo);
    expect(probedEvent.payload.branch).toBe('main');

    await fetch(
      `${info.baseUrl}${getApprovalDecidePath(created1.payload.id)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      },
    );
    await wait1;

    // Pair with a conflicting peer, archive sess-approval-git, then re-open
    // via approval.
    const peerRes = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'sess-peer',
        cwd: repoDir,
        dirtyFiles: ['src/shared.ts'],
      }),
    });
    expect(peerRes.status).toBe(200);
    await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' &&
        event.payload.id === 'sess-peer' &&
        event.payload.conflictWithSessionIds.includes('sess-approval-git'),
    );

    const archiveRes = await fetch(
      `${info.baseUrl}${getSessionArchivePath('sess-approval-git')}`,
      { method: 'POST' },
    );
    expect(archiveRes.status).toBe(200);
    await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' &&
        event.payload.id === 'sess-peer' &&
        event.payload.conflictWithSessionIds.length === 0,
    );

    const wait2 = fetch(`${info.baseUrl}${API_ROUTES.approvalsWait}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-approval-git',
        cwd: repoDir,
        toolName: 'write_file',
        toolInput: { path: 'src/shared.ts' },
      }),
    });
    const created2 = approvalCreatedEventSchema.parse(
      await nextEvent(
        (event) =>
          event.type === 'APPROVAL_CREATED' &&
          event.payload.id !== created1.payload.id,
      ),
    );

    const restoredPeer = sessionUpsertEventSchema.parse(
      await nextEvent(
        (event) =>
          event.type === 'SESSION_UPSERT' &&
          event.payload.id === 'sess-peer' &&
          event.payload.conflictWithSessionIds.includes('sess-approval-git'),
      ),
    );
    expect(restoredPeer.payload.conflictWithSessionIds).toEqual([
      'sess-approval-git',
    ]);
    expect(
      server.store.getSession('sess-approval-git')?.conflictWithSessionIds,
    ).toEqual(['sess-peer']);

    await fetch(
      `${info.baseUrl}${getApprovalDecidePath(created2.payload.id)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      },
    );
    await wait2;
  });

  it('configures ApprovalQueue timeout from AGY_DECK_APPROVAL_TIMEOUT_MS', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'daemon.db');
    const missingCache = path.join(dir, 'missing.json');

    vi.stubEnv('AGY_DECK_APPROVAL_TIMEOUT_MS', '60');
    try {
      const server = createDaemonServer({
        host: '127.0.0.1',
        port: 0,
        dbPath,
        projectsCachePath: missingCache,
      });
      ctx.servers.push(server);
      expect(server.config.approvalTimeoutMs).toBe(60);

      const info = await server.start();
      const waitRes = await fetch(
        `${info.baseUrl}${API_ROUTES.approvalsWait}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'sess-env-timeout',
            cwd: '/workspace/app',
            toolName: 'run_command',
            toolInput: { command: 'ls' },
          }),
        },
      );

      expect(waitRes.status).toBe(200);
      const parsed = approvalWaitResponseSchema.parse(await waitRes.json());
      expect(parsed).toMatchObject({
        status: 'timeout',
        decision: 'deny',
        reason: 'Approval timed out',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('prevents non-git repoRoot oscillation and preserves hydrated worktree state across restart', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'daemon.db');
    const missingCache = path.join(dir, 'missing-projects.json');
    const nonGitDir = path.join(dir, 'plain-dir');
    const mainRepo = path.join(dir, 'main-repo');
    const worktreeRepo = path.join(dir, 'wt-feature');
    fs.mkdirSync(nonGitDir);
    fs.mkdirSync(mainRepo);

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo, env: gitEnv });
    fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(mainRepo, 'src', 'shared.ts'),
      'export const v = 1;\n',
    );
    execFileSync('git', ['add', '.'], { cwd: mainRepo, env: gitEnv });
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: mainRepo,
      env: gitEnv,
    });
    execFileSync(
      'git',
      ['worktree', 'add', '-b', 'feat/restart', worktreeRepo],
      { cwd: mainRepo, env: gitEnv },
    );
    fs.writeFileSync(
      path.join(mainRepo, 'src', 'shared.ts'),
      'export const v = 2;\n',
    );
    fs.writeFileSync(
      path.join(worktreeRepo, 'src', 'shared.ts'),
      'export const v = 3;\n',
    );
    const canonicalMain = fs.realpathSync(mainRepo);

    const server1 = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      projectsCachePath: missingCache,
      gitProbeIntervalMs: 60_000,
      gitProbeDebounceMs: 10,
    });
    ctx.servers.push(server1);
    const info1 = await server1.start();

    const { ws, nextEvent } = connectWs(info1.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    // Ingest non-Git session with workspace.project_dir as repoRoot.
    const plainRes1 = await fetch(
      `${info1.baseUrl}${API_ROUTES.ingestStatus}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'sess-plain',
          cwd: nonGitDir,
          repoRoot: nonGitDir,
          status: 'running',
        }),
      },
    );
    expect(plainRes1.status).toBe(200);

    // Wait for scheduled not_git probe to clear repoRoot.
    await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' &&
        event.payload.id === 'sess-plain' &&
        event.payload.repoRoot === undefined,
    );

    // Subsequent status-reporter heartbeat keeps repoRoot undefined.
    const plainRes2 = await fetch(
      `${info1.baseUrl}${API_ROUTES.ingestStatus}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'sess-plain',
          cwd: nonGitDir,
          repoRoot: nonGitDir,
          status: 'running',
          currentAction: 'Editing notes',
        }),
      },
    );
    expect(plainRes2.status).toBe(200);
    const plainBody2 = ingestStatusResponseSchema.parse(await plainRes2.json());
    expect(plainBody2.session.repoRoot).toBeUndefined();

    const hbUpsert = sessionUpsertEventSchema.parse(
      await nextEvent(
        (event) =>
          event.type === 'SESSION_UPSERT' &&
          event.payload.id === 'sess-plain' &&
          event.payload.currentAction === 'Editing notes',
      ),
    );
    expect(hbUpsert.payload.repoRoot).toBeUndefined();

    // Next probe on nonGitDir is a no-op with zero extra SESSION_UPSERT events.
    const extraUpserts: WsEvent[] = [];
    const onMessage = (data: WebSocket.RawData): void => {
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Array.isArray(data)
          ? Buffer.concat(data).toString('utf8')
          : Buffer.from(data).toString('utf8');
      const parsed = wsEventSchema.parse(JSON.parse(text));
      if (parsed.type === 'SESSION_UPSERT') {
        extraUpserts.push(parsed);
      }
    };
    ws.on('message', onMessage);
    const probeChanged = await server1.gitProbeScheduler.probeCwd(nonGitDir);
    await new Promise((resolve) => setTimeout(resolve, 25));
    ws.off('message', onMessage);
    expect(probeChanged).toEqual([]);
    expect(extraUpserts).toEqual([]);

    // Ingest main + linked worktree sessions and wait for conflict probing.
    for (const payload of [
      { id: 'sess-main', cwd: mainRepo },
      { id: 'sess-wt', cwd: worktreeRepo },
    ]) {
      const res = await fetch(`${info1.baseUrl}${API_ROUTES.ingestStatus}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(200);
    }

    await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' &&
        event.payload.id === 'sess-wt' &&
        event.payload.repoRoot === canonicalMain &&
        event.payload.conflictWithSessionIds.includes('sess-main'),
    );

    await server1.stop();

    // Restart: hydrate into server2 and check early heartbeat before start().
    const server2 = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      projectsCachePath: missingCache,
      gitProbeIntervalMs: 60_000,
      gitProbeDebounceMs: 10,
    });
    ctx.servers.push(server2);

    const earlyHeartbeat = server2.store.ingestStatus({
      id: 'sess-wt',
      cwd: worktreeRepo,
      repoRoot: worktreeRepo,
      status: 'running',
    });
    expect(earlyHeartbeat.repoRoot).toBe(canonicalMain);
    expect(earlyHeartbeat.conflictWithSessionIds).toEqual(['sess-main']);

    const info2 = await server2.start();
    const resAfterStart = await fetch(
      `${info2.baseUrl}${API_ROUTES.ingestStatus}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'sess-wt',
          cwd: worktreeRepo,
          repoRoot: worktreeRepo,
          status: 'running',
        }),
      },
    );
    expect(resAfterStart.status).toBe(200);
    const bodyAfterStart = ingestStatusResponseSchema.parse(
      await resAfterStart.json(),
    );
    expect(bodyAfterStart.session.repoRoot).toBe(canonicalMain);
    expect(bodyAfterStart.session.conflictWithSessionIds).toEqual([
      'sess-main',
    ]);
  });

  it('launches a new session via POST /api/sessions, persists to SQLite, broadcasts SESSION_UPSERT, and probes git', async () => {
    const dir = createTempDir();
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    execFileSync('git', ['config', 'user.name', 'Test User'], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Test\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: repoDir,
      stdio: 'ignore',
    });

    const dbPath = path.join(dir, 'daemon.db');
    const launchSession = vi.fn<SessionLauncher>((params) =>
      Promise.resolve({
        sessionId: 'sess-created-int-1',
        cwd: fs.realpathSync(params.cwd),
        title: params.title ?? 'Integration New Session',
        pid: 9999,
      }),
    );

    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      projectsCachePath: path.join(dir, 'missing-projects.json'),
      gitProbeIntervalMs: 60_000,
      gitProbeDebounceMs: 10,
      launchSession,
    });
    ctx.servers.push(server);

    const info = await server.start();
    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    const res = await fetch(`${info.baseUrl}${API_ROUTES.sessions}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        cwd: repoDir,
        prompt: 'Verify integration session creation',
        title: 'Integration New Session',
      }),
    });
    expect(res.status).toBe(201);
    const created = createSessionResponseSchema.parse(await res.json());
    expect(created.session.id).toBe('sess-created-int-1');
    expect(created.session.status).toBe('running');

    const upsertEvent = await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' &&
        event.payload.id === 'sess-created-int-1',
    );
    expect(upsertEvent.type).toBe('SESSION_UPSERT');

    const probedEvent = await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' &&
        event.payload.id === 'sess-created-int-1' &&
        event.payload.repoRoot !== undefined,
    );
    expect(probedEvent.type).toBe('SESSION_UPSERT');

    const db = new Database(dbPath, { readonly: true });
    try {
      const row = db
        .prepare('SELECT id, title, status FROM sessions WHERE id = ?')
        .get('sess-created-int-1') as
        { id: string; title: string; status: string } | undefined;
      expect(row).toEqual({
        id: 'sess-created-int-1',
        title: 'Integration New Session',
        status: 'running',
      });
    } finally {
      db.close();
    }
  });

  it('serves real git diff and executes reply/handoff with WS and SQLite persistence', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'daemon.db');
    const missingCache = path.join(dir, 'missing-projects.json');
    const repoDir = path.join(dir, 'repo');
    const targetDir = path.join(dir, 'target-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });

    execFileSync('git', ['init'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', 'app.ts'], { cwd: repoDir });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-m',
        'init',
      ],
      { cwd: repoDir },
    );

    const agyCalls: Array<{
      file: string;
      args: readonly string[];
      cwd: string;
    }> = [];
    const launchCalls: Array<{
      cwd: string;
      prompt: string;
      sessionId?: string;
    }> = [];
    const commandRunner: CommandRunner = async (file, args, options) => {
      if (file === 'git') {
        const { execFileCommandRunner } = await import('./command-runner.js');
        return execFileCommandRunner(file, args, options);
      }
      agyCalls.push({ file, args, cwd: options.cwd });
      if (args.includes('--output-format')) {
        return {
          ok: true,
          stdout: JSON.stringify({ summary: 'Handed off state summary.' }),
          stderr: '',
        };
      }
      return { ok: true, stdout: 'Reply acknowledged', stderr: '' };
    };
    const launchSession: SessionLauncher = (params) => {
      launchCalls.push(params);
      return Promise.resolve({
        sessionId: 'child-e2e-1',
        cwd: params.cwd,
        title: 'Handoff Child',
        pid: 4321,
      });
    };

    const server1 = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      projectsCachePath: missingCache,
      gitProbeIntervalMs: 60_000,
      gitProbeDebounceMs: 10,
      commandRunner,
      launchSession,
    });
    ctx.servers.push(server1);
    const info = await server1.start();

    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    const ingestRes = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'sess-e2e',
        title: 'E2E Session',
        cwd: repoDir,
        status: 'idle',
      }),
    });
    expect(ingestRes.status).toBe(200);
    await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' && event.payload.id === 'sess-e2e',
    );

    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 2;\n');
    fs.writeFileSync(path.join(repoDir, 'notes.md'), '# Notes\n');
    fs.writeFileSync(
      path.join(repoDir, 'blob.bin'),
      Buffer.from([0x00, 0x01, 0x02]),
    );

    const diffRes = await fetch(
      `${info.baseUrl}${getSessionDiffPath('sess-e2e')}`,
    );
    expect(diffRes.status).toBe(200);
    const diffBody = sessionDiffResponseSchema.parse(await diffRes.json());
    expect(diffBody.diff).toContain('+export const x = 2;');
    expect(diffBody.dirtyFiles).toEqual(['app.ts', 'blob.bin', 'notes.md']);
    expect(diffBody.untrackedFiles).toEqual([
      { path: 'blob.bin', binary: true },
      { path: 'notes.md', content: '# Notes\n' },
    ]);

    const replyRes = await fetch(
      `${info.baseUrl}${getSessionReplyPath('sess-e2e')}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Run pnpm test' }),
      },
    );
    expect(replyRes.status).toBe(200);
    const replyBody = sessionReplyResponseSchema.parse(await replyRes.json());
    expect(replyBody.output).toBe('Reply acknowledged');
    expect(agyCalls[0]).toEqual({
      file: 'agy',
      args: ['--conversation', 'sess-e2e', '-p', 'Run pnpm test'],
      cwd: repoDir,
    });

    const handoffRes = await fetch(
      `${info.baseUrl}${getSessionHandoffPath('sess-e2e')}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetCwd: targetDir }),
      },
    );
    expect(handoffRes.status).toBe(200);
    const handoffBody = sessionHandoffResponseSchema.parse(
      await handoffRes.json(),
    );
    expect(handoffBody.parentSessionId).toBe('sess-e2e');
    expect(handoffBody.childSession.id).toBe('child-e2e-1');
    expect(handoffBody.childSession.status).toBe('running');
    expect(handoffBody.childSession.parentSessionId).toBe('sess-e2e');
    expect(handoffBody.childSession.cwd).toBe(targetDir);
    expect(agyCalls).toHaveLength(2);
    expect(launchCalls).toHaveLength(1);
    expect(launchCalls[0]?.cwd).toBe(targetDir);
    expect(launchCalls[0]?.sessionId).toBeTruthy();
    expect(launchCalls[0]?.prompt).toContain('Handed off state summary.');

    const childUpsert = await nextEvent(
      (event) =>
        event.type === 'SESSION_UPSERT' && event.payload.id === 'child-e2e-1',
    );
    const parsedUpsert = sessionUpsertEventSchema.parse(childUpsert);
    expect(parsedUpsert.payload.parentSessionId).toBe('sess-e2e');

    await server1.stop();

    const reloadedDb = new DaemonDatabase(dbPath);
    try {
      const persistedChild = reloadedDb
        .listSessions()
        .find((session) => session.id === 'child-e2e-1');
      expect(persistedChild?.parentSessionId).toBe('sess-e2e');
      expect(reloadedDb.listActivity('sess-e2e')[0]?.eventType).toBe(
        'SESSION_HANDOFF',
      );
    } finally {
      reloadedDb.close();
    }
  });

  it('wires config.agyBin into POST /api/sessions and correlates spawned AGY_DECK_SESSION_ID', async () => {
    const dir = createTempDir();
    const cwd = path.join(dir, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });

    const serverWithMissingBin = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'missing-bin.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
      agyBin: '/nonexistent/custom-agy-bin',
    });
    ctx.servers.push(serverWithMissingBin);
    const missingInfo = await serverWithMissingBin.start();

    const missingRes = await fetch(
      `${missingInfo.baseUrl}${API_ROUTES.sessions}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, prompt: 'Check agyBin wiring' }),
      },
    );
    expect(missingRes.status).toBe(503);
    const missingBody = apiErrorResponseSchema.parse(await missingRes.json());
    expect(missingBody.code).toBe('LAUNCH_FAILED');
    expect(missingBody.error).toContain('/nonexistent/custom-agy-bin');

    let capturedEnv: Record<string, string | undefined> | undefined;
    const serverWithLauncher = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'correlate.db'),
      projectsCachePath: path.join(dir, 'missing-projects-2.json'),
      launchSession: (params) => {
        const sessionId = params.sessionId ?? 'launched-corr-1';
        capturedEnv = { [AGY_DECK_SESSION_ID_ENV]: sessionId };
        return Promise.resolve({
          sessionId,
          cwd: params.cwd,
          title: 'Correlated Session',
          pid: 5555,
        });
      },
    });
    ctx.servers.push(serverWithLauncher);
    const info = await serverWithLauncher.start();

    const createRes = await fetch(`${info.baseUrl}${API_ROUTES.sessions}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd, prompt: 'Start correlated task' }),
    });
    expect(createRes.status).toBe(201);
    const created = createSessionResponseSchema.parse(await createRes.json());
    expect(created.session.id).toBe('launched-corr-1');
    expect(capturedEnv?.[AGY_DECK_SESSION_ID_ENV]).toBe('launched-corr-1');

    // Simulate status-reporter hook using AGY_DECK_SESSION_ID.
    const statusRes = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: capturedEnv?.[AGY_DECK_SESSION_ID_ENV],
        cwd,
        status: 'running',
        currentAction: 'Running correlated step',
      }),
    });
    expect(statusRes.status).toBe(200);

    const sessionsRes = await fetch(`${info.baseUrl}${API_ROUTES.sessions}`);
    const snapshot = getSessionsResponseSchema.parse(await sessionsRes.json());
    expect(snapshot.sessions).toHaveLength(1);
    expect(snapshot.sessions[0]?.id).toBe('launched-corr-1');
    expect(snapshot.sessions[0]?.currentAction).toBe('Running correlated step');
  });

  it('settles long-polling approval wait and rejects subsequent reply when session is archived', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'daemon.sqlite');
    const server = createDaemonServer({
      port: 0,
      dbPath,
      projectsCachePath: path.join(dir, 'missing-projects.json'),
      watchdogIntervalMs: 60_000,
      gitProbeIntervalMs: 60_000,
    });
    ctx.servers.push(server);

    const info = await server.start();
    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((event) => event.type === 'INIT_STATE');

    const waitPromise = fetch(`${info.baseUrl}${API_ROUTES.approvalsWait}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-archive-ws',
        cwd: dir,
        toolName: 'run_command',
        toolInput: { command: 'pnpm test' },
        timeoutMs: 30_000,
      }),
    });

    const createdEvent = approvalCreatedEventSchema.parse(
      await nextEvent(
        (event) =>
          event.type === 'APPROVAL_CREATED' &&
          event.payload.sessionId === 'sess-archive-ws',
      ),
    );
    const approvalId = createdEvent.payload.id;

    const archiveRes = await fetch(
      `${info.baseUrl}${getSessionArchivePath('sess-archive-ws')}`,
      { method: 'POST' },
    );
    expect(archiveRes.status).toBe(200);
    const archiveBody = sessionArchiveResponseSchema.parse(
      await archiveRes.json(),
    );
    expect(archiveBody.session.status).toBe('archived');

    const waitRes = await waitPromise;
    expect(waitRes.status).toBe(200);
    expect(approvalWaitResponseSchema.parse(await waitRes.json())).toEqual({
      approvalId,
      status: 'rejected',
      decision: 'deny',
      reason: 'Session archived',
    });

    const archivedUpsert = sessionUpsertEventSchema.parse(
      await nextEvent(
        (event) =>
          event.type === 'SESSION_UPSERT' &&
          event.payload.id === 'sess-archive-ws' &&
          event.payload.status === 'archived',
      ),
    );
    expect(archivedUpsert.payload.status).toBe('archived');

    const resolvedEvent = approvalResolvedEventSchema.parse(
      await nextEvent(
        (event) =>
          event.type === 'APPROVAL_RESOLVED' && event.payload.id === approvalId,
      ),
    );
    expect(resolvedEvent.payload.status).toBe('rejected');

    const snapshotRes = await fetch(`${info.baseUrl}${API_ROUTES.sessions}`);
    expect(snapshotRes.status).toBe(200);
    const snapshot = getSessionsResponseSchema.parse(await snapshotRes.json());
    expect(
      snapshot.sessions.find((s) => s.id === 'sess-archive-ws')?.status,
    ).toBe('archived');
    expect(
      snapshot.approvals.filter(
        (a) => a.sessionId === 'sess-archive-ws' && a.status === 'pending',
      ),
    ).toHaveLength(0);
    expect(snapshot.approvals.find((a) => a.id === approvalId)?.status).toBe(
      'rejected',
    );

    const replyRes = await fetch(
      `${info.baseUrl}${getSessionReplyPath('sess-archive-ws')}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'too late' }),
      },
    );
    expect(replyRes.status).toBe(409);
    expect(apiErrorResponseSchema.parse(await replyRes.json()).code).toBe(
      'SESSION_ARCHIVED',
    );
  });

  it('enforces distinct idle timeouts for statusline and lifecycle heartbeats and validates heartbeatSource', async () => {
    const dir = createTempDir();
    let now = 1_000_000;
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
      heartbeatIdleTimeoutMs: 1_000,
      lifecycleIdleTimeoutMs: 5_000,
      watchdogIntervalMs: 50,
      now: () => now,
    });
    ctx.servers.push(server);

    const info = await server.start();
    const { nextEvent } = connectWs(info.wsUrl);
    await nextEvent((e) => e.type === 'INIT_STATE');

    const badRes = await fetch(`${info.baseUrl}${API_ROUTES.ingestStatus}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'sess-invalid-source',
        cwd: '/workspace/bad',
        heartbeatSource: 'polling',
      }),
    });
    expect(badRes.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await badRes.json()).code).toBe(
      'VALIDATION_ERROR',
    );

    const statuslineRes = await fetch(
      `${info.baseUrl}${API_ROUTES.ingestStatus}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'sess-statusline',
          cwd: '/workspace/sl',
          status: 'running',
        }),
      },
    );
    expect(statuslineRes.status).toBe(200);

    const lifecycleRes = await fetch(
      `${info.baseUrl}${API_ROUTES.ingestStatus}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'sess-lifecycle',
          cwd: '/workspace/lc',
          status: 'running',
          heartbeatSource: 'lifecycle',
        }),
      },
    );
    expect(lifecycleRes.status).toBe(200);

    // Advance past statusline idle timeout (1s) but before lifecycle (5s).
    now = 1_001_500;
    const slIdleEvent = sessionUpsertEventSchema.parse(
      await nextEvent(
        (e) =>
          e.type === 'SESSION_UPSERT' &&
          e.payload.id === 'sess-statusline' &&
          e.payload.status === 'idle',
      ),
    );
    expect(slIdleEvent.payload.status).toBe('idle');

    const midRes = await fetch(`${info.baseUrl}${API_ROUTES.sessions}`);
    const midSnapshot = getSessionsResponseSchema.parse(await midRes.json());
    expect(
      midSnapshot.sessions.find((s) => s.id === 'sess-statusline')?.status,
    ).toBe('idle');
    expect(
      midSnapshot.sessions.find((s) => s.id === 'sess-lifecycle')?.status,
    ).toBe('running');

    // Advance past lifecycle idle timeout (5s).
    now = 1_005_500;
    const lcIdleEvent = sessionUpsertEventSchema.parse(
      await nextEvent(
        (e) =>
          e.type === 'SESSION_UPSERT' &&
          e.payload.id === 'sess-lifecycle' &&
          e.payload.status === 'idle',
      ),
    );
    expect(lcIdleEvent.payload.status).toBe('idle');
  });
});
