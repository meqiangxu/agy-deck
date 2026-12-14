import { type Server as HttpServer } from 'node:http';
import { createAdaptorServer } from '@hono/node-server';
import { API_ROUTES, getDaemonBaseUrl, getDaemonWsUrl } from '@agy-deck/shared';
import { createApp } from './app.js';
import {
  type DaemonConfig,
  type DaemonRuntimeInfo,
  type DaemonServerOptions,
  resolveDaemonConfig,
} from './config.js';
import { DaemonDatabase } from './db.js';
import { DaemonStore } from './store.js';
import { HeartbeatWatchdog } from './watchdog.js';
import { WsHub } from './ws-hub.js';

/** Running or configurable local daemon server handle. */
export interface DaemonServer {
  readonly config: DaemonConfig;
  readonly store: DaemonStore;
  start(): Promise<DaemonRuntimeInfo>;
  stop(): Promise<void>;
}

/**
 * Creates a local agy-deck daemon server backed by SQLite, Hono HTTP routes,
 * a WebSocket hub on /ws, and the 15s idle heartbeat watchdog.
 */
export function createDaemonServer(
  options: DaemonServerOptions = {},
): DaemonServer {
  const config = resolveDaemonConfig(options);
  const db = new DaemonDatabase(config.dbPath);
  const wsHub = new WsHub();
  const store = new DaemonStore({
    db,
    now: options.now,
    onEvent: (event) => {
      wsHub.broadcast(event);
    },
  });

  store.hydrate(config.projectsCachePath);

  const watchdog = new HeartbeatWatchdog({
    store,
    idleTimeoutMs: config.heartbeatIdleTimeoutMs,
    intervalMs: config.watchdogIntervalMs,
  });

  const app = createApp(store);
  const httpServer = createAdaptorServer({
    fetch: app.fetch,
  }) as HttpServer;

  wsHub.attach(httpServer, API_ROUTES.ws, () => store.getSnapshot());

  let started = false;
  let stopped = false;

  return {
    config,
    store,
    async start(): Promise<DaemonRuntimeInfo> {
      if (stopped) {
        throw new Error('Cannot start a daemon server that has been stopped');
      }
      if (!started) {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error): void => {
            httpServer.off('listening', onListening);
            reject(error);
          };
          const onListening = (): void => {
            httpServer.off('error', onError);
            resolve();
          };
          httpServer.once('error', onError);
          httpServer.once('listening', onListening);
          httpServer.listen(config.port, config.host);
        });
        started = true;
        watchdog.start();
      }

      const address = httpServer.address();
      if (!address || typeof address === 'string') {
        throw new Error('Daemon server did not bind to an IP/port');
      }

      const boundPort = address.port;
      return {
        host: config.host,
        port: boundPort,
        baseUrl: getDaemonBaseUrl(config.host, boundPort),
        wsUrl: getDaemonWsUrl(config.host, boundPort, API_ROUTES.ws),
      };
    },
    async stop(): Promise<void> {
      if (stopped) {
        return;
      }
      stopped = true;

      watchdog.stop();
      await wsHub.close();

      if (httpServer.listening) {
        await new Promise<void>((resolve, reject) => {
          httpServer.close((error) => {
            if (error) {
              reject(error);
              return;
            }
            resolve();
          });
        });
      }

      db.close();
    },
  };
}
