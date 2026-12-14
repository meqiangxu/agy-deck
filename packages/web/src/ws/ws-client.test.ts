import { type WsEvent } from '@agy-deck/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ConnectionStatus,
  createDashboardStore,
} from '../store/dashboard-store.js';
import {
  DaemonWsClient,
  type WebSocketLike,
  computeReconnectDelayMs,
} from './ws-client.js';

class FakeWebSocket implements WebSocketLike {
  readonly url: string;
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  closedCount = 0;

  constructor(url: string) {
    this.url = url;
  }

  close(): void {
    this.closedCount += 1;
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitMessage(data: unknown): void {
    this.onmessage?.({ data });
  }

  emitError(): void {
    this.onerror?.({});
  }

  emitClose(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

describe('computeReconnectDelayMs', () => {
  it('computes exponential backoff capped at maxDelayMs', () => {
    const opts = {
      initialDelayMs: 500,
      maxDelayMs: 4000,
      backoffFactor: 2,
      jitterRatio: 0,
    };

    expect(computeReconnectDelayMs(0, opts)).toBe(500);
    expect(computeReconnectDelayMs(1, opts)).toBe(1000);
    expect(computeReconnectDelayMs(2, opts)).toBe(2000);
    expect(computeReconnectDelayMs(3, opts)).toBe(4000);
    expect(computeReconnectDelayMs(4, opts)).toBe(4000);
  });

  it('clamps negative attempts and applies symmetric jitter within maxDelayMs', () => {
    expect(computeReconnectDelayMs(-1, { jitterRatio: 0 })).toBe(500);
    expect(computeReconnectDelayMs(0)).toBeGreaterThanOrEqual(400);
    expect(computeReconnectDelayMs(0)).toBeLessThanOrEqual(600);

    const jitterOpts = {
      initialDelayMs: 1000,
      maxDelayMs: 5000,
      backoffFactor: 2,
      jitterRatio: 0.2,
    };

    expect(computeReconnectDelayMs(0, { ...jitterOpts, random: () => 0 })).toBe(
      800,
    );
    expect(
      computeReconnectDelayMs(0, { ...jitterOpts, random: () => 0.5 }),
    ).toBe(1000);
    expect(computeReconnectDelayMs(0, { ...jitterOpts, random: () => 1 })).toBe(
      1200,
    );
    expect(
      computeReconnectDelayMs(10, { ...jitterOpts, random: () => 1 }),
    ).toBe(5000);
  });
});

describe('DaemonWsClient', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('transitions statuses and reconnects with exponential backoff', () => {
    const sockets: FakeWebSocket[] = [];
    const statuses: ConnectionStatus[] = [];
    const client = new DaemonWsClient({
      url: 'ws://127.0.0.1:4099/ws',
      initialDelayMs: 500,
      maxDelayMs: 2000,
      jitterRatio: 0,
      onEvent: () => undefined,
      onStatusChange: (status) => {
        statuses.push(status);
      },
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    client.start();
    expect(sockets).toHaveLength(1);
    expect(statuses).toEqual(['connecting']);

    sockets[0]?.emitOpen();
    expect(statuses).toEqual(['connecting', 'connected']);
    expect(client.getReconnectAttempt()).toBe(0);

    // Disconnect -> schedules 500ms reconnect
    sockets[0]?.emitClose();
    expect(statuses).toEqual(['connecting', 'connected', 'disconnected']);
    expect(client.getReconnectAttempt()).toBe(1);

    vi.advanceTimersByTime(499);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    expect(statuses.at(-1)).toBe('connecting');

    // Fail second attempt before open -> schedules 1000ms reconnect
    sockets[1]?.emitClose();
    expect(client.getReconnectAttempt()).toBe(2);
    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);

    // Open third attempt -> resets attempt counter to 0
    sockets[2]?.emitOpen();
    expect(client.getReconnectAttempt()).toBe(0);
    expect(statuses.at(-1)).toBe('connected');

    client.stop();
  });

  it('replaces stale store state when INIT_STATE arrives after reconnect', () => {
    const sockets: FakeWebSocket[] = [];
    const store = createDashboardStore();
    const client = new DaemonWsClient({
      url: 'ws://127.0.0.1:4099/ws',
      initialDelayMs: 500,
      jitterRatio: 0,
      onEvent: (event) => {
        store.getState().applyWsEvent(event);
      },
      onStatusChange: (status) => {
        store.getState().setConnectionStatus(status);
      },
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    client.start();
    sockets[0]?.emitOpen();

    const firstInit: WsEvent = {
      type: 'INIT_STATE',
      payload: {
        sessions: [
          {
            id: 'old-session',
            title: 'Old',
            cwd: '/workspace/old',
            isWorktree: false,
            status: 'running',
            currentAction: 'Working',
            contextUsagePct: 10,
            dirtyFiles: [],
            conflictWithSessionIds: [],
            updatedAt: 100,
          },
        ],
        approvals: [],
      },
    };
    sockets[0]?.emitMessage(JSON.stringify(firstInit));
    expect(Object.keys(store.getState().sessions)).toEqual(['old-session']);

    // Simulate daemon restart
    sockets[0]?.emitClose();
    vi.advanceTimersByTime(500);
    sockets[1]?.emitOpen();

    const secondInit: WsEvent = {
      type: 'INIT_STATE',
      payload: {
        sessions: [
          {
            id: 'new-session',
            title: 'New',
            cwd: '/workspace/new',
            isWorktree: true,
            status: 'idle',
            currentAction: 'Ready',
            contextUsagePct: 0,
            dirtyFiles: [],
            conflictWithSessionIds: [],
            updatedAt: 200,
          },
        ],
        approvals: [],
      },
    };
    sockets[1]?.emitMessage(JSON.stringify(secondInit));
    expect(Object.keys(store.getState().sessions)).toEqual(['new-session']);

    client.stop();
  });

  it('reports malformed JSON and invalid schemas without crashing', () => {
    const sockets: FakeWebSocket[] = [];
    const errors: string[] = [];
    const events: WsEvent[] = [];

    const client = new DaemonWsClient({
      url: 'ws://127.0.0.1:4099/ws',
      onEvent: (event) => {
        events.push(event);
      },
      onStatusChange: () => undefined,
      onError: (message) => {
        errors.push(message);
      },
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    client.start();
    sockets[0]?.emitOpen();
    sockets[0]?.emitMessage('{not-valid-json');
    sockets[0]?.emitMessage(JSON.stringify({ type: 'UNKNOWN_EVENT' }));
    sockets[0]?.emitMessage(12345);

    expect(events).toHaveLength(0);
    expect(errors).toHaveLength(3);

    client.stop();
  });

  it('cancels pending reconnects and ignores late socket events on stop', () => {
    const sockets: FakeWebSocket[] = [];
    const statuses: ConnectionStatus[] = [];

    const client = new DaemonWsClient({
      url: 'ws://127.0.0.1:4099/ws',
      initialDelayMs: 500,
      jitterRatio: 0,
      onEvent: () => undefined,
      onStatusChange: (status) => {
        statuses.push(status);
      },
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    client.start();
    const firstSocket = sockets[0];
    firstSocket?.emitClose();
    client.stop();

    vi.advanceTimersByTime(5000);
    expect(sockets).toHaveLength(1);

    // Late events on stopped socket are ignored
    firstSocket?.emitOpen();
    expect(statuses.at(-1)).toBe('disconnected');
  });

  it('uses defaultCreateWebSocket adapter and forwards lifecycle events', () => {
    const created: Array<{
      url: string;
      readyState: number;
      closeCalls: Array<{ code?: number; reason?: string }>;
      onopen: ((event: unknown) => void) | null;
      onmessage: ((event: { data: unknown }) => void) | null;
      onerror: ((event: unknown) => void) | null;
      onclose: ((event: unknown) => void) | null;
    }> = [];

    class GlobalMockWs {
      url: string;
      readyState = 0;
      closeCalls: Array<{ code?: number; reason?: string }> = [];
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onclose: ((event: unknown) => void) | null = null;

      constructor(url: string) {
        this.url = url;
        created.push(this);
      }

      close(code?: number, reason?: string): void {
        this.closeCalls.push({ code, reason });
        this.readyState = 3;
      }
    }

    vi.stubGlobal('WebSocket', GlobalMockWs);

    const events: WsEvent[] = [];
    const errors: string[] = [];
    const statuses: ConnectionStatus[] = [];
    const client = new DaemonWsClient({
      url: 'ws://127.0.0.1:4099/ws',
      onEvent: (event) => events.push(event),
      onStatusChange: (status) => statuses.push(status),
      onError: (message) => errors.push(message),
    });

    client.start();
    client.start();
    expect(created).toHaveLength(1);
    const ws = created[0];
    expect(ws?.url).toBe('ws://127.0.0.1:4099/ws');

    ws?.onopen?.({});
    expect(statuses).toEqual(['connecting', 'connected']);

    ws?.onmessage?.({
      data: JSON.stringify({
        type: 'INIT_STATE',
        payload: { sessions: [], approvals: [] },
      }),
    });
    expect(events).toHaveLength(1);

    ws?.onerror?.({});
    expect(errors).toEqual(['WebSocket connection error']);

    client.stop();
    expect(ws?.closeCalls).toEqual([{ code: 1000, reason: 'Client stopped' }]);
    expect(statuses.at(-1)).toBe('disconnected');

    ws?.onclose?.({});
    expect(statuses.at(-1)).toBe('disconnected');
  });

  it('handles createWebSocket throw, onerror, onEvent throw, and close error', () => {
    const sockets: FakeWebSocket[] = [];
    const errors: string[] = [];
    const statuses: ConnectionStatus[] = [];
    let attempt = 0;
    let shouldThrowOnEvent: 'error' | 'string' | null = null;

    const client = new DaemonWsClient({
      url: 'ws://127.0.0.1:4099/ws',
      initialDelayMs: 100,
      jitterRatio: 0,
      onEvent: () => {
        if (shouldThrowOnEvent === 'error') {
          throw new Error('handler boom');
        }
        if (shouldThrowOnEvent === 'string') {
          // eslint-disable-next-line @typescript-eslint/only-throw-error
          throw 'non-error boom';
        }
      },
      onStatusChange: (status) => statuses.push(status),
      onError: (message) => errors.push(message),
      createWebSocket: (url) => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error('connect failed');
        }
        if (attempt === 2) {
          // eslint-disable-next-line @typescript-eslint/only-throw-error
          throw 'string failure';
        }
        const ws = new FakeWebSocket(url);
        ws.close = () => {
          throw new Error('close failed');
        };
        sockets.push(ws);
        return ws;
      },
    });

    client.start();
    expect(errors).toEqual(['connect failed']);
    expect(statuses.at(-1)).toBe('disconnected');
    expect(client.getReconnectAttempt()).toBe(1);

    vi.advanceTimersByTime(100);
    expect(errors).toEqual(['connect failed', 'Failed to create WebSocket']);
    expect(client.getReconnectAttempt()).toBe(2);

    vi.advanceTimersByTime(200);
    expect(sockets).toHaveLength(1);
    const active = sockets[0];
    active?.emitOpen();
    expect(client.getReconnectAttempt()).toBe(0);

    active?.emitError();
    expect(errors.at(-1)).toBe('WebSocket connection error');

    shouldThrowOnEvent = 'error';
    active?.emitMessage(
      JSON.stringify({
        type: 'INIT_STATE',
        payload: { sessions: [], approvals: [] },
      }),
    );
    expect(errors.at(-1)).toBe('handler boom');

    shouldThrowOnEvent = 'string';
    active?.emitMessage(
      JSON.stringify({
        type: 'INIT_STATE',
        payload: { sessions: [], approvals: [] },
      }),
    );
    expect(errors.at(-1)).toBe('Error handling WS event');

    client.stop();
    expect(statuses.at(-1)).toBe('disconnected');

    // Stale socket error is ignored after stop
    active?.emitError();
    expect(errors.at(-1)).toBe('Error handling WS event');
  });
});
