import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_ROUTES } from '@agy-deck/shared';
import { startDaemonFromCli } from './cli.js';
import { DaemonDatabase } from './db.js';
import { type DaemonServer, createDaemonServer } from './server.js';
import { DaemonStore } from './store.js';
import { WsHub } from './ws-hub.js';

interface TestContext {
  tempDirs: string[];
  servers: DaemonServer[];
  rawServers: Array<{ close: (cb: () => void) => void }>;
}

const ctx: TestContext = {
  tempDirs: [],
  servers: [],
  rawServers: [],
};

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-daemon-life-'));
  ctx.tempDirs.push(dir);
  return dir;
}

function createServerOptions(dir: string, port = 0) {
  return {
    host: '127.0.0.1',
    port,
    dbPath: path.join(dir, 'daemon.db'),
    projectsCachePath: path.join(dir, 'projects.json'),
  };
}

async function occupyEphemeralPort(): Promise<number> {
  const blocker = net.createServer();
  ctx.rawServers.push(blocker);
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const addr = blocker.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind blocker socket');
  }
  return addr.port;
}

function httpGetWithAgent(
  url: string,
  agent: http.Agent,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
  });
}

afterEach(async () => {
  vi.restoreAllMocks();

  for (const server of ctx.servers.splice(0)) {
    try {
      await server.stop();
    } catch {
      // Ignore cleanup errors from negative-path tests.
    }
  }

  for (const rawServer of ctx.rawServers.splice(0)) {
    await new Promise<void>((resolve) => {
      rawServer.close(() => {
        resolve();
      });
    });
  }

  for (const dir of ctx.tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('createDaemonServer lifecycle', () => {
  it('closes SQLite DB when initialization fails after DB open', () => {
    const dir = createTempDir();
    const closeSpy = vi.spyOn(DaemonDatabase.prototype, 'close');
    vi.spyOn(DaemonStore.prototype, 'hydrate').mockImplementation(() => {
      throw new Error('hydrate boom');
    });

    expect(() => createDaemonServer(createServerOptions(dir))).toThrow(
      'hydrate boom',
    );
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('deduplicates concurrent start() and repeated start() calls', async () => {
    const dir = createTempDir();
    const server = createDaemonServer(createServerOptions(dir));
    ctx.servers.push(server);

    const [first, second, third] = await Promise.all([
      server.start(),
      server.start(),
      server.start(),
    ]);
    const fourth = await server.start();

    expect(first).toEqual(second);
    expect(second).toEqual(third);
    expect(third).toEqual(fourth);
    expect(first.port).toBeGreaterThan(0);
  });

  it('cleans up SQLite DB when start() fails with EADDRINUSE', async () => {
    const dir = createTempDir();
    const occupiedPort = await occupyEphemeralPort();
    const closeSpy = vi.spyOn(DaemonDatabase.prototype, 'close');

    const server = createDaemonServer(createServerOptions(dir, occupiedPort));
    ctx.servers.push(server);

    await expect(server.start()).rejects.toThrow();
    expect(closeSpy).toHaveBeenCalled();

    await expect(server.stop()).resolves.toBeUndefined();
  });

  it('cleans up resources and process listeners on CLI startup failure', async () => {
    const dir = createTempDir();
    const occupiedPort = await occupyEphemeralPort();
    const closeSpy = vi.spyOn(DaemonDatabase.prototype, 'close');

    const initialSigintCount = process.listenerCount('SIGINT');
    const initialSigtermCount = process.listenerCount('SIGTERM');

    await expect(
      startDaemonFromCli(createServerOptions(dir, occupiedPort)),
    ).rejects.toThrow();

    expect(closeSpy).toHaveBeenCalled();
    expect(process.listenerCount('SIGINT')).toBe(initialSigintCount);
    expect(process.listenerCount('SIGTERM')).toBe(initialSigtermCount);
  });

  it('still closes HTTP server and SQLite DB if wsHub.close() fails', async () => {
    const dir = createTempDir();
    const server = createDaemonServer(createServerOptions(dir));
    ctx.servers.push(server);

    const info = await server.start();
    const dbCloseSpy = vi.spyOn(DaemonDatabase.prototype, 'close');
    const wsCloseSpy = vi
      .spyOn(WsHub.prototype, 'close')
      .mockRejectedValueOnce(new Error('ws close boom'));

    await expect(server.stop()).rejects.toThrow('ws close boom');
    expect(wsCloseSpy).toHaveBeenCalledTimes(1);
    expect(dbCloseSpy).toHaveBeenCalled();

    await expect(
      fetch(`${info.baseUrl}${API_ROUTES.sessions}`),
    ).rejects.toThrow();
  });

  it('handles concurrent stop() and stop() during in-flight start()', async () => {
    const dir = createTempDir();
    const server = createDaemonServer(createServerOptions(dir));
    ctx.servers.push(server);

    const startPromise = server.start();
    const [stop1, stop2] = await Promise.all([server.stop(), server.stop()]);
    expect(stop1).toBeUndefined();
    expect(stop2).toBeUndefined();

    await expect(startPromise).rejects.toThrow(
      'Cannot start a daemon server that has been stopped',
    );
  });

  it('stops promptly even with an idle HTTP keep-alive connection', async () => {
    const dir = createTempDir();
    const server = createDaemonServer(createServerOptions(dir));
    ctx.servers.push(server);

    const info = await server.start();
    const agent = new http.Agent({
      keepAlive: true,
      keepAliveMsecs: 10_000,
    });

    try {
      const response = await httpGetWithAgent(
        `${info.baseUrl}${API_ROUTES.sessions}`,
        agent,
      );
      expect(response.statusCode).toBe(200);

      const startedAt = Date.now();
      await server.stop();
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(1_500);
    } finally {
      agent.destroy();
    }
  });

  it('disables Node requestTimeout while keeping headersTimeout intact', () => {
    const dir = createTempDir();
    let capturedServer: http.Server | undefined;
    vi.spyOn(WsHub.prototype, 'attach').mockImplementation((httpServer) => {
      capturedServer = httpServer;
    });

    const server = createDaemonServer(createServerOptions(dir));
    ctx.servers.push(server);

    expect(capturedServer).toBeDefined();
    expect(capturedServer?.requestTimeout).toBe(0);
    expect(capturedServer?.headersTimeout).toBeGreaterThan(0);
  });
});
