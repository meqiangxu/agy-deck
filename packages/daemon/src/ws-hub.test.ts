import http, { IncomingMessage } from 'node:http';
import { type AddressInfo, type Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RawData, WebSocket } from 'ws';
import { type InitStatePayload, type WsEvent } from '@agy-deck/shared';
import { WsHub } from './ws-hub.js';

const servers: http.Server[] = [];
const hubs: WsHub[] = [];
const clients: WebSocket[] = [];

const emptyInitState = (): InitStatePayload => ({
  sessions: [],
  approvals: [],
});

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString('utf8');
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  return Buffer.from(data).toString('utf8');
}

async function startHttpServer(): Promise<{
  server: http.Server;
  port: number;
}> {
  const server = http.createServer();
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return { server, port: address.port };
}

async function connectClient(
  url: string,
  headers?: Record<string, string>,
): Promise<{ ws: WebSocket; firstMessage: WsEvent }> {
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    clients.push(ws);
    ws.once('message', (data) => {
      resolve({
        ws,
        firstMessage: JSON.parse(rawDataToString(data)) as WsEvent,
      });
    });
    ws.once('error', reject);
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) {
    if (
      client.readyState === WebSocket.OPEN ||
      client.readyState === WebSocket.CONNECTING
    ) {
      client.terminate();
    }
  }
  for (const hub of hubs.splice(0)) {
    await hub.close();
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});

describe('WsHub', () => {
  it('tracks client count, broadcasts to clients, and detaches on close', async () => {
    const { server, port } = await startHttpServer();
    const hub = new WsHub();
    hubs.push(hub);
    hub.attach(server, '/ws', emptyInitState);

    expect(hub.getClientCount()).toBe(0);
    // Broadcast with zero clients is a safe no-op.
    expect(() => {
      hub.broadcast({ type: 'INIT_STATE', payload: emptyInitState() });
    }).not.toThrow();

    const first = await connectClient(`ws://127.0.0.1:${String(port)}/ws`);
    expect(first.firstMessage.type).toBe('INIT_STATE');
    expect(hub.getClientCount()).toBe(1);

    const second = await connectClient(`ws://127.0.0.1:${String(port)}/ws`);
    expect(hub.getClientCount()).toBe(2);

    const event: WsEvent = {
      type: 'SESSION_UPSERT',
      payload: {
        id: 'sess-1',
        title: 'Demo',
        cwd: '/workspace/demo',
        isWorktree: false,
        status: 'running',
        currentAction: 'Testing',
        contextUsagePct: 10,
        dirtyFiles: [],
        conflictWithSessionIds: [],
        updatedAt: 1_000,
      },
    };

    const msg1 = new Promise<WsEvent>((resolve) => {
      first.ws.once('message', (data) => {
        resolve(JSON.parse(rawDataToString(data)) as WsEvent);
      });
    });
    const msg2 = new Promise<WsEvent>((resolve) => {
      second.ws.once('message', (data) => {
        resolve(JSON.parse(rawDataToString(data)) as WsEvent);
      });
    });

    hub.broadcast(event);
    expect(await msg1).toEqual(event);
    expect(await msg2).toEqual(event);

    await new Promise<void>((resolve) => {
      first.ws.once('close', () => {
        resolve();
      });
      first.ws.close();
    });
    await vi.waitFor(() => {
      expect(hub.getClientCount()).toBe(1);
    });

    await hub.close();
    expect(hub.getClientCount()).toBe(0);
    expect(server.listenerCount('upgrade')).toBe(0);
  });

  it('logs and continues broadcasting when a client send throws', async () => {
    const { server, port } = await startHttpServer();
    const hub = new WsHub();
    hubs.push(hub);
    hub.attach(server, '/ws', emptyInitState);

    const first = await connectClient(`ws://127.0.0.1:${String(port)}/ws`);
    const second = await connectClient(`ws://127.0.0.1:${String(port)}/ws`);
    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    const secondMessage = new Promise<WsEvent>((resolve) => {
      second.ws.once('message', (data) => {
        resolve(JSON.parse(rawDataToString(data)) as WsEvent);
      });
    });

    vi.spyOn(WebSocket.prototype, 'send').mockImplementationOnce(() => {
      throw new Error('send failed');
    });

    const event: WsEvent = { type: 'INIT_STATE', payload: emptyInitState() };
    hub.broadcast(event);

    expect(warnSpy).toHaveBeenCalledWith(
      '[daemon] WebSocket broadcast send error:',
      expect.any(Error),
    );
    expect(await secondMessage).toEqual(event);
    expect(first.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('logs warning if sending INIT_STATE throws on handshake', async () => {
    const { server, port } = await startHttpServer();
    const hub = new WsHub();
    hubs.push(hub);
    hub.attach(server, '/ws', emptyInitState);

    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    vi.spyOn(WebSocket.prototype, 'send').mockImplementationOnce(() => {
      throw new Error('handshake send failed');
    });

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
      clients.push(ws);
      ws.once('open', () => {
        resolve();
      });
      ws.once('error', reject);
    });

    expect(warnSpy).toHaveBeenCalledWith(
      '[daemon] Failed to send INIT_STATE:',
      expect.any(Error),
    );
  });

  it('rejects malformed URLs, wrong paths, and non-loopback origins', async () => {
    const { server, port } = await startHttpServer();
    const hub = new WsHub();
    hubs.push(hub);
    hub.attach(server, '/ws', emptyInitState);

    // Malformed upgrade URL via direct upgrade event dispatch.
    const socket = new PassThrough();
    const writeSpy = vi.spyOn(socket, 'write');
    const destroySpy = vi.spyOn(socket, 'destroy');
    const fakeReq = new IncomingMessage(socket as unknown as Socket);
    fakeReq.url = 'http://[invalid';
    server.emit('upgrade', fakeReq, socket, Buffer.alloc(0));
    expect(writeSpy).toHaveBeenCalledWith('HTTP/1.1 400 Bad Request\r\n\r\n');
    expect(destroySpy).toHaveBeenCalled();

    // Non-matching pathname -> 404
    const wrongPathStatus = await new Promise<number | undefined>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/other`);
      clients.push(ws);
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode);
      });
      ws.once('error', () => undefined);
    });
    expect(wrongPathStatus).toBe(404);

    // Non-loopback Origin -> 403
    const forbiddenStatus = await new Promise<number | undefined>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`, {
        headers: { origin: 'https://evil.com' },
      });
      clients.push(ws);
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode);
      });
      ws.once('error', () => undefined);
    });
    expect(forbiddenStatus).toBe(403);
  });
});
