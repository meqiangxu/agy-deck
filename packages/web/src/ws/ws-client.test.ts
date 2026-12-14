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
});

describe('DaemonWsClient', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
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
});
