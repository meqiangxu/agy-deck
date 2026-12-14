import { useEffect } from 'react';
import { dashboardStore } from '../store/dashboard-store.js';
import { DaemonWsClient } from './ws-client.js';

/** Options for {@link useDaemonConnection}. */
export interface UseDaemonConnectionOptions {
  wsUrl?: string;
  enabled?: boolean;
}

/**
 * Manages the daemon WebSocket connection lifecycle in sync with the
 * dashboard Zustand store. Safe under React 19 StrictMode double-mounts.
 */
export function useDaemonConnection(
  options: UseDaemonConnectionOptions = {},
): void {
  const enabled = options.enabled ?? true;
  const wsUrl = options.wsUrl;

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    const store = dashboardStore.getState();
    const client = new DaemonWsClient({
      ...(wsUrl !== undefined ? { url: wsUrl } : {}),
      onEvent: (event) => {
        store.applyWsEvent(event);
      },
      onStatusChange: (status) => {
        store.setConnectionStatus(status);
      },
      onError: (message) => {
        store.setLastError(message);
      },
    });

    client.start();

    return () => {
      client.stop();
    };
  }, [enabled, wsUrl]);
}
