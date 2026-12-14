import {
  type ChildProcessWithoutNullStreams,
  execFile,
  spawn,
} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import WebSocket from 'ws';
import {
  type WsEvent,
  approvalDecideResponseSchema,
  getApprovalDecidePath,
  hookDecisionOutputSchema,
  wsEventSchema,
} from '@agy-deck/shared';
import { type DaemonServer, createDaemonServer } from './server.js';

const execFileAsync = promisify(execFile);
const hooksBuildScriptPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'hooks',
  'scripts',
  'build.mjs',
);

interface SpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface WsClient {
  ws: WebSocket;
  nextEvent: (predicate?: (event: WsEvent) => boolean) => Promise<WsEvent>;
}

const tempDirs: string[] = [];
const activeChildren: ChildProcessWithoutNullStreams[] = [];
const activeSockets: WebSocket[] = [];
const activeServers: DaemonServer[] = [];

let bundleDir = '';
let approvalGateBinPath = '';

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function connectWs(wsUrl: string): Promise<WsClient> {
  const queue: WsEvent[] = [];
  const waiters: Array<{
    predicate: (event: WsEvent) => boolean;
    resolve: (event: WsEvent) => void;
    reject: (error: Error) => void;
  }> = [];

  const ws = new WebSocket(wsUrl);
  activeSockets.push(ws);

  ws.on('message', (data) => {
    const rawText = Buffer.isBuffer(data)
      ? data.toString('utf8')
      : Array.isArray(data)
        ? Buffer.concat(data).toString('utf8')
        : Buffer.from(data).toString('utf8');
    const parsed = wsEventSchema.parse(JSON.parse(rawText));
    const idx = waiters.findIndex((waiter) => waiter.predicate(parsed));
    if (idx !== -1) {
      const [waiter] = waiters.splice(idx, 1);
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

  return nextEvent((event) => event.type === 'INIT_STATE').then(() => ({
    ws,
    nextEvent,
  }));
}

function spawnApprovalGate(
  env: Record<string, string>,
  stdinPayload: string,
): {
  child: ChildProcessWithoutNullStreams;
  done: Promise<SpawnResult>;
} {
  const child = spawn(process.execPath, [approvalGateBinPath], {
    env: {
      PATH: process.env.PATH ?? '',
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  activeChildren.push(child);

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
  child.stdin.end(stdinPayload);

  const done = new Promise<SpawnResult>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });

  return { child, done };
}

function createHookInput(sessionId: string, command: string): string {
  return JSON.stringify({
    sessionId,
    cwd: '/workspace/e2e-app',
    toolName: 'run_command',
    toolInput: { command },
  });
}

beforeAll(async () => {
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-e2e-hook-bundle-'));
  await execFileAsync(process.execPath, [
    hooksBuildScriptPath,
    '--out-dir',
    bundleDir,
  ]);
  approvalGateBinPath = path.join(bundleDir, 'approval-gate.js');
});

afterEach(async () => {
  vi.unstubAllEnvs();

  for (const child of activeChildren.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }

  for (const ws of activeSockets.splice(0)) {
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      ws.terminate();
    }
  }

  for (const server of activeServers.splice(0).reverse()) {
    await server.stop();
  }

  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  if (bundleDir) {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
});

describe('bundled approval-gate <-> live daemon E2E', () => {
  it('propagates daemon AGY_DECK_APPROVAL_TIMEOUT_MS when hook omits timeoutMs', async () => {
    const dir = createTempDir('agy-e2e-daemon-env-');
    vi.stubEnv('AGY_DECK_APPROVAL_TIMEOUT_MS', '80');

    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
    });
    activeServers.push(server);
    expect(server.config.approvalTimeoutMs).toBe(80);

    const info = await server.start();
    const startMs = Date.now();
    const exit = await spawnApprovalGate(
      { AGY_DECK_DAEMON_URL: info.baseUrl },
      createHookInput('sess-e2e-daemon-timeout', 'sleep 5'),
    ).done;
    const elapsedMs = Date.now() - startMs;

    expect(elapsedMs).toBeLessThan(3_000);
    expect(exit.code).toBe(0);
    expect(exit.stderr).toBe('');
    expect(exit.stdout).toBe(
      '{"decision":"deny","reason":"Approval timed out"}\n',
    );
    expect(hookDecisionOutputSchema.parse(JSON.parse(exit.stdout))).toEqual({
      decision: 'deny',
      reason: 'Approval timed out',
    });

    const snapshot = server.store.getSnapshot();
    expect(snapshot.approvals).toHaveLength(1);
    expect(snapshot.approvals[0]).toMatchObject({
      sessionId: 'sess-e2e-daemon-timeout',
      status: 'timeout',
      reason: 'Approval timed out',
    });
    expect(server.store.getSession('sess-e2e-daemon-timeout')?.status).toBe(
      'running',
    );
  });

  it('handles interactive allow and deny decisions through live daemon', async () => {
    const dir = createTempDir('agy-e2e-decide-');
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
      approvalTimeoutMs: 10_000,
    });
    activeServers.push(server);

    const info = await server.start();
    const wsClient = await connectWs(info.wsUrl);

    const allowRun = spawnApprovalGate(
      { AGY_DECK_DAEMON_URL: info.baseUrl },
      createHookInput('sess-e2e-decide', 'pnpm test'),
    );
    const allowCreated = await wsClient.nextEvent(
      (event) => event.type === 'APPROVAL_CREATED',
    );
    expect(allowCreated.type).toBe('APPROVAL_CREATED');
    if (allowCreated.type !== 'APPROVAL_CREATED') {
      throw new Error('Expected APPROVAL_CREATED event');
    }
    const allowId = allowCreated.payload.id;
    expect(server.store.getSession('sess-e2e-decide')?.status).toBe('blocked');

    const allowRes = await fetch(
      `${info.baseUrl}${getApprovalDecidePath(allowId)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      },
    );
    expect(allowRes.status).toBe(200);
    approvalDecideResponseSchema.parse(await allowRes.json());

    const allowExit = await allowRun.done;
    expect(allowExit.code).toBe(0);
    expect(allowExit.stderr).toBe('');
    expect(allowExit.stdout).toBe('{"decision":"allow"}\n');
    expect(server.store.getApproval(allowId)?.status).toBe('approved');
    expect(server.store.getSession('sess-e2e-decide')?.status).toBe('running');

    const denyRun = spawnApprovalGate(
      { AGY_DECK_DAEMON_URL: info.baseUrl },
      createHookInput('sess-e2e-decide', 'rm -rf /tmp/x'),
    );
    const denyCreated = await wsClient.nextEvent(
      (event) =>
        event.type === 'APPROVAL_CREATED' && event.payload.id !== allowId,
    );
    if (denyCreated.type !== 'APPROVAL_CREATED') {
      throw new Error('Expected APPROVAL_CREATED event');
    }
    const denyId = denyCreated.payload.id;

    const denyRes = await fetch(
      `${info.baseUrl}${getApprovalDecidePath(denyId)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          decision: 'deny',
          reason: 'Blocked by operator',
        }),
      },
    );
    expect(denyRes.status).toBe(200);
    approvalDecideResponseSchema.parse(await denyRes.json());

    const denyExit = await denyRun.done;
    expect(denyExit.code).toBe(0);
    expect(denyExit.stderr).toBe('');
    expect(denyExit.stdout).toBe(
      '{"decision":"deny","reason":"Blocked by operator"}\n',
    );
    expect(server.store.getApproval(denyId)).toMatchObject({
      status: 'rejected',
      reason: 'Blocked by operator',
    });
    expect(server.store.getSession('sess-e2e-decide')?.status).toBe('running');
  });

  it('lets explicit hook AGY_DECK_APPROVAL_TIMEOUT_MS override longer daemon default', async () => {
    const dir = createTempDir('agy-e2e-hook-override-');
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
      approvalTimeoutMs: 10_000,
    });
    activeServers.push(server);

    const info = await server.start();
    const startMs = Date.now();
    const exit = await spawnApprovalGate(
      {
        AGY_DECK_DAEMON_URL: info.baseUrl,
        AGY_DECK_APPROVAL_TIMEOUT_MS: '80',
      },
      createHookInput('sess-e2e-hook-override', 'echo wait'),
    ).done;
    const elapsedMs = Date.now() - startMs;

    expect(elapsedMs).toBeLessThan(3_000);
    expect(exit.code).toBe(0);
    expect(exit.stderr).toBe('');
    expect(exit.stdout).toBe(
      '{"decision":"deny","reason":"Approval timed out"}\n',
    );

    const snapshot = server.store.getSnapshot();
    expect(snapshot.approvals[0]).toMatchObject({
      sessionId: 'sess-e2e-hook-override',
      status: 'timeout',
      reason: 'Approval timed out',
    });
    expect(server.store.getSession('sess-e2e-hook-override')?.status).toBe(
      'running',
    );
  });

  it('aborts pending approval on SIGINT and restores session to running', async () => {
    const dir = createTempDir('agy-e2e-sigint-');
    const server = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(dir, 'daemon.db'),
      projectsCachePath: path.join(dir, 'missing-projects.json'),
      approvalTimeoutMs: 10_000,
    });
    activeServers.push(server);

    const info = await server.start();
    const wsClient = await connectWs(info.wsUrl);

    const run = spawnApprovalGate(
      { AGY_DECK_DAEMON_URL: info.baseUrl },
      createHookInput('sess-e2e-sigint', 'sleep 30'),
    );
    const created = await wsClient.nextEvent(
      (event) => event.type === 'APPROVAL_CREATED',
    );
    if (created.type !== 'APPROVAL_CREATED') {
      throw new Error('Expected APPROVAL_CREATED event');
    }
    const approvalId = created.payload.id;
    expect(server.store.getSession('sess-e2e-sigint')?.status).toBe('blocked');

    run.child.kill('SIGINT');
    const [exit, resolved] = await Promise.all([
      run.done,
      wsClient.nextEvent(
        (event) =>
          event.type === 'APPROVAL_RESOLVED' && event.payload.id === approvalId,
      ),
    ]);

    expect(exit.code).toBe(130);
    expect(exit.stdout).toBe('');
    expect(exit.stderr).toBe('');
    expect(resolved.type).toBe('APPROVAL_RESOLVED');
    expect(server.store.getApproval(approvalId)).toMatchObject({
      status: 'timeout',
      reason: 'Client disconnected',
    });
    expect(server.store.getSession('sess-e2e-sigint')?.status).toBe('running');
  });
});
