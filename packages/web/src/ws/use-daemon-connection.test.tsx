import { type SessionState } from '@agy-deck/shared';
import { act, render } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultWsUrl } from '../config/endpoints.js';
import { dashboardStore } from '../store/dashboard-store.js';
import {
  type UseDaemonConnectionOptions,
  useDaemonConnection,
} from './use-daemon-connection.js';

interface CloseCall {
  code: number | undefined;
  reason: string | undefined;
}

class MockWebSocket {
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = 0;
  closeCalls: CloseCall[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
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

function makeSession(id: string): SessionState {
  return {
    id,
    title: `Session ${id}`,
    cwd: '/tmp/repo',
    isWorktree: false,
    status: 'running',
    currentAction: 'Working',
    contextUsagePct: 10,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 2000,
  };
}

function ConnectionHarness(props: UseDaemonConnectionOptions) {
  useDaemonConnection(props);
  return null;
}

describe('useDaemonConnection', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    dashboardStore.getState().reset();
    vi.stubGlobal('WebSocket', MockWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    dashboardStore.getState().reset();
  });

  it('does not open a WebSocket when enabled is false', () => {
    render(<ConnectionHarness enabled={false} />);

    expect(MockWebSocket.instances).toHaveLength(0);
    expect(dashboardStore.getState().connectionStatus).toBe('disconnected');
  });

  it('connects, hydrates store events, surfaces errors, and closes', () => {
    const { unmount } = render(
      <ConnectionHarness wsUrl="ws://127.0.0.1:4999/ws" />,
    );

    expect(MockWebSocket.instances).toHaveLength(1);
    const socket = MockWebSocket.instances[0];
    expect(socket?.url).toBe('ws://127.0.0.1:4999/ws');
    expect(dashboardStore.getState().connectionStatus).toBe('connecting');

    act(() => {
      socket?.emitOpen();
    });
    expect(dashboardStore.getState().connectionStatus).toBe('connected');

    const session = makeSession('s-1');
    act(() => {
      socket?.emitMessage(
        JSON.stringify({
          type: 'INIT_STATE',
          payload: {
            sessions: [session],
            approvals: [],
          },
        }),
      );
    });
    expect(dashboardStore.getState().hasHydrated).toBe(true);
    expect(dashboardStore.getState().sessions['s-1']?.title).toBe(
      'Session s-1',
    );

    act(() => {
      socket?.emitError();
    });
    expect(dashboardStore.getState().lastError).toBe(
      'WebSocket connection error',
    );

    act(() => {
      socket?.emitMessage('{bad-json');
    });
    expect(dashboardStore.getState().lastError).toBe(
      'Received malformed JSON WebSocket frame',
    );

    act(() => {
      socket?.emitClose();
    });
    expect(dashboardStore.getState().connectionStatus).toBe('disconnected');

    unmount();
  });

  it('uses resolved default WS URL when wsUrl is omitted', () => {
    vi.stubGlobal('window', {
      location: { protocol: 'file:', host: '' },
    });

    const { unmount } = render(<ConnectionHarness />);
    expect(MockWebSocket.instances[0]?.url).toBe(getDefaultWsUrl());
    unmount();
  });

  it('is safe under React 19 StrictMode double-mount and unmount', () => {
    const { unmount } = render(
      <StrictMode>
        <ConnectionHarness wsUrl="ws://127.0.0.1:4099/ws" />
      </StrictMode>,
    );

    expect(MockWebSocket.instances).toHaveLength(2);
    const firstSocket = MockWebSocket.instances[0];
    const secondSocket = MockWebSocket.instances[1];

    expect(firstSocket?.closeCalls).toEqual([
      { code: 1000, reason: 'Client stopped' },
    ]);

    // Late events from the stopped first socket must be ignored.
    act(() => {
      firstSocket?.emitOpen();
    });
    expect(dashboardStore.getState().connectionStatus).toBe('connecting');

    act(() => {
      secondSocket?.emitOpen();
      secondSocket?.emitMessage(
        JSON.stringify({
          type: 'SESSION_UPSERT',
          payload: makeSession('s-strict'),
        }),
      );
    });
    expect(dashboardStore.getState().connectionStatus).toBe('connected');
    expect(dashboardStore.getState().sessions['s-strict']).toBeDefined();

    unmount();
    expect(secondSocket?.closeCalls).toEqual([
      { code: 1000, reason: 'Client stopped' },
    ]);
    expect(dashboardStore.getState().connectionStatus).toBe('disconnected');
  });

  it('stops previous client when wsUrl changes or enabled turns false', () => {
    const { rerender, unmount } = render(
      <ConnectionHarness wsUrl="ws://127.0.0.1:4099/ws" enabled />,
    );
    const firstSocket = MockWebSocket.instances[0];

    rerender(<ConnectionHarness wsUrl="ws://127.0.0.1:4100/ws" enabled />);
    expect(firstSocket?.closeCalls).toEqual([
      { code: 1000, reason: 'Client stopped' },
    ]);
    expect(MockWebSocket.instances).toHaveLength(2);
    const secondSocket = MockWebSocket.instances[1];
    expect(secondSocket?.url).toBe('ws://127.0.0.1:4100/ws');

    rerender(
      <ConnectionHarness wsUrl="ws://127.0.0.1:4100/ws" enabled={false} />,
    );
    expect(secondSocket?.closeCalls).toEqual([
      { code: 1000, reason: 'Client stopped' },
    ]);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(dashboardStore.getState().connectionStatus).toBe('disconnected');

    unmount();
  });
});
