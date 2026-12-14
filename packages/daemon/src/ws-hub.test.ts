import http, { type Server as HttpServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { type InitStatePayload } from '@agy-deck/shared';
import { DEFAULT_WS_MAX_PAYLOAD_BYTES, WsHub } from './ws-hub.js';

interface TestContext {
  hubs: WsHub[];
  servers: HttpServer[];
  sockets: WebSocket[];
}

const ctx: TestContext = {
  hubs: [],
  servers: [],
  sockets: [],
};

const EMPTY_STATE: InitStatePayload = {
  sessions: [],
  approvals: [],
};

async function startHttpServer(): Promise<{
  server: HttpServer;
  wsUrl: string;
}> {
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  ctx.servers.push(server);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind test HTTP server');
  }

  return {
    server,
    wsUrl: `ws://127.0.0.1:${String(addr.port)}/ws`,
  };
}

function connectClient(wsUrl: string): Promise<{
  ws: WebSocket;
  messages: string[];
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ctx.sockets.push(ws);
    const messages: string[] = [];

    ws.on('message', (data) => {
      messages.push(
        Buffer.isBuffer(data)
          ? data.toString('utf8')
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.from(data).toString('utf8'),
      );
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
  for (const ws of ctx.sockets.splice(0)) {
    ws.terminate();
  }

  for (const hub of ctx.hubs.splice(0)) {
    await hub.close();
  }

  for (const server of ctx.servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});

describe('WsHub', () => {
  it('replaces duplicate attach() listeners on the same server', async () => {
    const { server, wsUrl } = await startHttpServer();
    const hub = new WsHub();
    ctx.hubs.push(hub);

    hub.attach(server, '/ws', () => EMPTY_STATE);
    hub.attach(server, '/ws', () => EMPTY_STATE);

    expect(server.listenerCount('upgrade')).toBe(1);

    const { messages } = await connectClient(wsUrl);
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0] ?? '{}')).toEqual({
      type: 'INIT_STATE',
      payload: EMPTY_STATE,
    });
  });

  it('detaches from the previous server when re-attached elsewhere', async () => {
    const first = await startHttpServer();
    const second = await startHttpServer();
    const hub = new WsHub();
    ctx.hubs.push(hub);

    hub.attach(first.server, '/ws', () => EMPTY_STATE);
    expect(first.server.listenerCount('upgrade')).toBe(1);

    hub.attach(second.server, '/ws', () => EMPTY_STATE);
    expect(first.server.listenerCount('upgrade')).toBe(0);
    expect(second.server.listenerCount('upgrade')).toBe(1);

    const { messages } = await connectClient(second.wsUrl);
    expect(messages).toHaveLength(1);
  });

  it('rejects attach() after close()', async () => {
    const { server } = await startHttpServer();
    const hub = new WsHub();
    ctx.hubs.push(hub);

    await hub.close();

    expect(() => {
      hub.attach(server, '/ws', () => EMPTY_STATE);
    }).toThrow('Cannot attach a closed WsHub');
  });

  it('validates maxPayload and closes oversized messages with 1009', async () => {
    expect(DEFAULT_WS_MAX_PAYLOAD_BYTES).toBe(64 * 1024);
    expect(() => new WsHub({ maxPayload: 0 })).toThrow(RangeError);
    expect(() => new WsHub({ maxPayload: -1 })).toThrow(RangeError);
    expect(() => new WsHub({ maxPayload: 1.5 })).toThrow(RangeError);

    const { server, wsUrl } = await startHttpServer();
    const hub = new WsHub({ maxPayload: 128 });
    ctx.hubs.push(hub);
    hub.attach(server, '/ws', () => EMPTY_STATE);

    const { ws } = await connectClient(wsUrl);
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
