import http, { IncomingMessage } from 'node:http';
import { type AddressInfo, type Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RawData, WebSocket } from 'ws';
import { type InitStatePayload, type WsEvent } from '@agy-deck/shared';
import { DEFAULT_WS_MAX_PAYLOAD_BYTES, WsHub } from './ws-hub.js';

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
  wsUrl: string;
}> {
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    server,
    port: address.port,
    wsUrl: `ws://127.0.0.1:${String(address.port)}/ws`,
  };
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

function connectClientWithBuffer(wsUrl: string): Promise<{
  ws: WebSocket;
  messages: string[];
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    clients.push(ws);
    const messages: string[] = [];

    ws.on('message', (data) => {
      messages.push(rawDataToString(data));
    });

    ws.once('open', () => {
      setTimeout(() => {
        resolve({ ws, messages });
      }, 30);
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
    const { server, wsUrl } = await startHttpServer();
    const hub = new WsHub();
    hubs.push(hub);
    hub.attach(server, '/ws', emptyInitState);

    expect(hub.getClientCount()).toBe(0);
    // Broadcast with zero clients is a safe no-op.
    expect(() => {
      hub.broadcast({ type: 'INIT_STATE', payload: emptyInitState() });
    }).not.toThrow();

    const first = await connectClient(wsUrl);
    expect(first.firstMessage.type).toBe('INIT_STATE');
    expect(hub.getClientCount()).toBe(1);

    const second = await connectClient(wsUrl);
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
    const { server, wsUrl } = await startHttpServer();
    const hub = new WsHub();
    hubs.push(hub);
    hub.attach(server, '/ws', emptyInitState);

    const first = await connectClient(wsUrl);
    const second = await connectClient(wsUrl);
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
    const { server, wsUrl } = await startHttpServer();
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
      const ws = new WebSocket(wsUrl);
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
    const { server, port, wsUrl } = await startHttpServer();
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
      const ws = new WebSocket(wsUrl, {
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

  it('replaces duplicate attach() listeners on the same server', async () => {
    const { server, wsUrl } = await startHttpServer();
    const hub = new WsHub();
    hubs.push(hub);

    hub.attach(server, '/ws', emptyInitState);
    hub.attach(server, '/ws', emptyInitState);

    expect(server.listenerCount('upgrade')).toBe(1);

    const { messages } = await connectClientWithBuffer(wsUrl);
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0] ?? '{}')).toEqual({
      type: 'INIT_STATE',
      payload: emptyInitState(),
    });
  });

  it('detaches from the previous server when re-attached elsewhere', async () => {
    const first = await startHttpServer();
    const second = await startHttpServer();
    const hub = new WsHub();
    hubs.push(hub);

    hub.attach(first.server, '/ws', emptyInitState);
    expect(first.server.listenerCount('upgrade')).toBe(1);

    hub.attach(second.server, '/ws', emptyInitState);
    expect(first.server.listenerCount('upgrade')).toBe(0);
    expect(second.server.listenerCount('upgrade')).toBe(1);

    const { messages } = await connectClientWithBuffer(second.wsUrl);
    expect(messages).toHaveLength(1);
  });

  it('rejects attach() after close()', async () => {
    const { server } = await startHttpServer();
    const hub = new WsHub();
    hubs.push(hub);

    await hub.close();

    expect(() => {
      hub.attach(server, '/ws', emptyInitState);
    }).toThrow('Cannot attach a closed WsHub');
  });

  it('validates maxPayload and closes oversized messages with 1009', async () => {
    expect(DEFAULT_WS_MAX_PAYLOAD_BYTES).toBe(64 * 1024);
    expect(() => new WsHub({ maxPayload: 0 })).toThrow(RangeError);
    expect(() => new WsHub({ maxPayload: -1 })).toThrow(RangeError);
    expect(() => new WsHub({ maxPayload: 1.5 })).toThrow(RangeError);

    const { server, wsUrl } = await startHttpServer();
    const hub = new WsHub({ maxPayload: 128 });
    hubs.push(hub);
    hub.attach(server, '/ws', emptyInitState);

    const { ws } = await connectClientWithBuffer(wsUrl);
    const closePromise = new Promise<number>((resolve) => {
      ws.once('close', (code) => {
        resolve(code);
      });
    });

    ws.send('x'.repeat(256));
    const closeCode = await closePromise;
    expect(closeCode).toBe(1009);
  });
});
