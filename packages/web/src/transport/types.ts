import { type InitStatePayload, type WsEvent } from '@agy-deck/shared';
import { type DaemonApiClient } from '../api/client.js';
import {
  type ConnectionStatus,
  type DashboardView,
} from '../store/dashboard-store.js';

/** Active transport mode backing the dashboard UI. */
export type DashboardTransportMode = 'http-ws' | 'mcp-app';

/** Optional host-supplied navigation target delivered on tool events. */
export interface TransportNavigationHint {
  readonly view?: DashboardView;
  readonly sessionId?: string;
}

/** Normalized subset of MCP App host capabilities used to gate UI. */
export interface TransportHostCapabilities {
  readonly serverTools: boolean;
  readonly message: boolean;
  readonly updateModelContext: boolean;
  readonly openLinks: boolean;
}

/** Callbacks passed to {@link DashboardTransport.subscribe}. */
export interface TransportSubscribeHandlers {
  readonly onEvent: (event: WsEvent) => void;
  readonly onSnapshot?: (snapshot: InitStatePayload) => void;
  readonly onStatusChange: (status: ConnectionStatus) => void;
  readonly onError?: (message: string) => void;
  /** False once the user has navigated away from the host hint. */
  readonly isNavigationCurrent?: () => boolean;
  readonly onNavigate?: (hint: TransportNavigationHint) => void;
}

/** Optional overrides passed when subscribing to a transport. */
export interface TransportSubscribeOptions {
  readonly wsUrl?: string;
}

/**
 * Abstract transport backing all dashboard RPCs and live event streams.
 * Implemented by standalone HTTP+WS mode and embedded MCP App mode.
 */
export interface DashboardTransport extends DaemonApiClient {
  readonly mode: DashboardTransportMode;
  subscribe(
    handlers: TransportSubscribeHandlers,
    options?: TransportSubscribeOptions,
  ): () => void;
  openFileInHost?(filePath: string): Promise<boolean>;
  canOpenFileInHost?(): boolean;
  getHostCapabilities?(): TransportHostCapabilities;
}
