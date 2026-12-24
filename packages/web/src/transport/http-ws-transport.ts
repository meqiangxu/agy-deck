import { createDaemonApiClient } from '../api/client.js';
import { DaemonWsClient, type WebSocketLike } from '../ws/ws-client.js';
import {
  type DashboardTransport,
  type TransportSubscribeHandlers,
  type TransportSubscribeOptions,
} from './types.js';

/** Configuration options for {@link createHttpWsTransport}. */
export interface HttpWsTransportOptions {
  readonly baseUrl?: string;
  readonly wsUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly createWebSocket?: (url: string) => WebSocketLike;
}

/**
 * Creates a standalone browser transport backed by daemon HTTP API calls and
 * an auto-reconnecting WebSocket feed.
 *
 * Resolves `createDaemonApiClient` per invocation so tests stubbing
 * `globalThis.fetch` continue working without recreating the transport.
 */
export function createHttpWsTransport(
  options: HttpWsTransportOptions = {},
): DashboardTransport {
  const getClient = () =>
    createDaemonApiClient({
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    });

  return {
    mode: 'http-ws',

    getSessions(signal) {
      return getClient().getSessions(signal);
    },

    decideApproval(approvalId, input, signal) {
      return getClient().decideApproval(approvalId, input, signal);
    },

    archiveSession(sessionId, signal) {
      return getClient().archiveSession(sessionId, signal);
    },

    getSessionDiff(sessionId, signal) {
      return getClient().getSessionDiff(sessionId, signal);
    },

    postSessionReply(sessionId, input, signal) {
      return getClient().postSessionReply(sessionId, input, signal);
    },

    handoffSession(sessionId, input, signal) {
      return getClient().handoffSession(sessionId, input, signal);
    },

    createSession(input, signal) {
      return getClient().createSession(input, signal);
    },

    seedMockData(signal) {
      return getClient().seedMockData(signal);
    },

    subscribe(
      handlers: TransportSubscribeHandlers,
      subscribeOptions?: TransportSubscribeOptions,
    ): () => void {
      const wsUrl = subscribeOptions?.wsUrl ?? options.wsUrl;
      const client = new DaemonWsClient({
        ...(wsUrl !== undefined ? { url: wsUrl } : {}),
        onEvent: handlers.onEvent,
        onStatusChange: handlers.onStatusChange,
        ...(handlers.onError !== undefined
          ? { onError: handlers.onError }
          : {}),
        ...(options.createWebSocket !== undefined
          ? { createWebSocket: options.createWebSocket }
          : {}),
      });

      client.start();
      return () => {
        client.stop();
      };
    },
  };
}
