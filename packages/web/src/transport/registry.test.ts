import { renderHook, act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDashboardStore } from '../store/dashboard-store.js';
import {
  getDashboardTransport,
  resetDashboardTransport,
  setDashboardTransport,
  useDashboardTransport,
} from './registry.js';
import { type DashboardTransport } from './types.js';

function createMockTransport(
  mode: DashboardTransport['mode'] = 'mcp-app',
): DashboardTransport {
  return {
    mode,
    getSessions: vi.fn().mockResolvedValue({ sessions: [], approvals: [] }),
    decideApproval: vi.fn(),
    archiveSession: vi.fn(),
    getSessionDiff: vi.fn(),
    postSessionReply: vi.fn(),
    handoffSession: vi.fn(),
    createSession: vi.fn(),
    seedMockData: vi.fn().mockResolvedValue({ sessions: [], approvals: [] }),
    subscribe: vi.fn(() => () => undefined),
  };
}

describe('transport registry', () => {
  afterEach(() => {
    resetDashboardTransport();
  });

  it('defaults to http-ws transport and notifies React hooks on switch', () => {
    expect(getDashboardTransport().mode).toBe('http-ws');

    const { result } = renderHook(() => useDashboardTransport());
    expect(result.current.mode).toBe('http-ws');

    const custom = createMockTransport('mcp-app');
    act(() => {
      setDashboardTransport(custom);
    });
    expect(result.current).toBe(custom);
    expect(result.current.mode).toBe('mcp-app');

    act(() => {
      resetDashboardTransport();
    });
    expect(result.current.mode).toBe('http-ws');
  });

  it('routes dashboardStore.refreshSnapshot through active transport', async () => {
    const getSessions = vi.fn().mockResolvedValue({
      sessions: [],
      approvals: [],
    });
    const custom: DashboardTransport = {
      ...createMockTransport('mcp-app'),
      getSessions,
    };
    setDashboardTransport(custom);

    const store = createDashboardStore();
    store.getState().setLastError('Sticky error');
    await store.getState().refreshSnapshot();

    expect(getSessions).toHaveBeenCalledTimes(1);
    expect(store.getState().hasHydrated).toBe(true);
    expect(store.getState().lastError).toBe('Sticky error');
  });

  it('preserves lastError when hydrateSnapshot is called with clearLastError: false', () => {
    const store = createDashboardStore();
    store.getState().setLastError('Poll error');
    store
      .getState()
      .hydrateSnapshot(
        { sessions: [], approvals: [] },
        { clearLastError: false },
      );
    expect(store.getState().lastError).toBe('Poll error');
  });
});
