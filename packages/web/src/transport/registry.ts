import { useSyncExternalStore } from 'react';
import { createHttpWsTransport } from './http-ws-transport.js';
import { type DashboardTransport } from './types.js';

let activeTransport: DashboardTransport | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

/** Returns the active dashboard transport, lazily defaulting to HTTP+WS. */
export function getDashboardTransport(): DashboardTransport {
  activeTransport ??= createHttpWsTransport();
  return activeTransport;
}

/** Replaces the active dashboard transport and notifies subscribers. */
export function setDashboardTransport(transport: DashboardTransport): void {
  if (activeTransport === transport) {
    return;
  }
  activeTransport = transport;
  notifyListeners();
}

/** Resets the active transport back to a fresh default HTTP+WS transport. */
export function resetDashboardTransport(): void {
  activeTransport = createHttpWsTransport();
  notifyListeners();
}

/** Subscribes to active transport replacement events. */
export function subscribeTransportChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React hook returning the current active {@link DashboardTransport}. */
export function useDashboardTransport(): DashboardTransport {
  return useSyncExternalStore(
    subscribeTransportChange,
    getDashboardTransport,
    getDashboardTransport,
  );
}
