import { useEffect } from 'react';
import { dashboardStore } from '../store/dashboard-store.js';
import { useDashboardTransport } from '../transport/registry.js';

/** Options for {@link useDaemonConnection}. */
export interface UseDaemonConnectionOptions {
  wsUrl?: string;
  enabled?: boolean;
}

/**
 * Manages the active dashboard transport subscription lifecycle in sync with
 * the dashboard Zustand store. Safe under React 19 StrictMode double-mounts.
 */
export function useDaemonConnection(
  options: UseDaemonConnectionOptions = {},
): void {
  const enabled = options.enabled ?? true;
  const wsUrl = options.wsUrl;
  const transport = useDashboardTransport();

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    const store = dashboardStore.getState();
    const unsubscribe = transport.subscribe(
      {
        onEvent: (event) => {
          store.applyWsEvent(event);
        },
        onSnapshot: (snapshot) => {
          store.hydrateSnapshot(snapshot, { clearLastError: false });
        },
        onStatusChange: (status) => {
          store.setConnectionStatus(status);
        },
        onError: (message) => {
          store.setLastError(message);
        },
        onNavigate: (hint) => {
          if (hint.view !== undefined) {
            store.setActiveView(hint.view);
          }
          if (hint.sessionId !== undefined) {
            if (dashboardStore.getState().activeView === 'review-inbox') {
              store.closeInspector();
              store.selectReviewSession(hint.sessionId);
            } else {
              store.selectSession(hint.sessionId);
            }
          }
        },
      },
      wsUrl !== undefined ? { wsUrl } : undefined,
    );

    return () => {
      unsubscribe();
    };
  }, [transport, enabled, wsUrl]);
}
