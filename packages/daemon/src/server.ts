import { type Server as HttpServer } from 'node:http';
import { createAdaptorServer } from '@hono/node-server';
import { API_ROUTES, getDaemonBaseUrl, getDaemonWsUrl } from '@agy-deck/shared';
import { AgyExecutor } from './agy-executor.js';
import { createApp } from './app.js';
import { ApprovalQueue } from './approval-queue.js';
import {
  type DaemonConfig,
  type DaemonRuntimeInfo,
  type DaemonServerOptions,
  resolveDaemonConfig,
} from './config.js';
import { DaemonDatabase } from './db.js';
import { GitDiffExecutor } from './git-diff.js';
import { GitProbeScheduler } from './git-probe-scheduler.js';
import { createSessionLauncher } from './session-launcher.js';
import { DaemonStore } from './store.js';
import { HeartbeatWatchdog } from './watchdog.js';
import { WsHub } from './ws-hub.js';

/** Running or configurable local daemon server handle. */
export interface DaemonServer {
  readonly config: DaemonConfig;
  readonly store: DaemonStore;
  readonly approvalQueue: ApprovalQueue;
  readonly gitProbeScheduler: GitProbeScheduler;
  readonly gitDiffExecutor: GitDiffExecutor;
  readonly agyExecutor: AgyExecutor;
  start(): Promise<DaemonRuntimeInfo>;
  stop(): Promise<void>;
}

function closeHttpServer(httpServer: HttpServer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    httpServer.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
    httpServer.closeIdleConnections();
  });
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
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
  let wsHub: WsHub | undefined;
  let approvalQueue: ApprovalQueue | undefined;

  try {
    wsHub = new WsHub();
    const activeWsHub = wsHub;
    const schedulerRef: { current?: GitProbeScheduler } = {};
    const store = new DaemonStore({
      db,
      now: options.now,
      onEvent: (event) => {
        activeWsHub.broadcast(event);
      },
      onSessionCwdChange: (session) => {
        schedulerRef.current?.scheduleCwd(session.cwd);
      },
      onSessionArchive: (session) => {
        schedulerRef.current?.pruneWorktrees();
        approvalQueue?.cancelSessionApprovals(session.id);
      },
    });

    store.hydrate(config.projectsCachePath);

    const activeApprovalQueue = new ApprovalQueue({
      store,
      defaultTimeoutMs: config.approvalTimeoutMs,
    });
    activeApprovalQueue.expireOrphanedApprovals('Daemon restarted');
    approvalQueue = activeApprovalQueue;

    const watchdog = new HeartbeatWatchdog({
      store,
      idleTimeoutMs: config.heartbeatIdleTimeoutMs,
      lifecycleIdleTimeoutMs: config.lifecycleIdleTimeoutMs,
      intervalMs: config.watchdogIntervalMs,
    });

    const gitProbeScheduler = new GitProbeScheduler({
      store,
      intervalMs: config.gitProbeIntervalMs,
      timeoutMs: config.gitProbeTimeoutMs,
      debounceMs: config.gitProbeDebounceMs,
      concurrency: config.gitProbeConcurrency,
    });
    schedulerRef.current = gitProbeScheduler;

    const shutdownController = new AbortController();
    const gitDiffExecutor = new GitDiffExecutor({
      commandRunner: options.commandRunner,
      timeoutMs: config.gitDiffTimeoutMs,
      concurrency: config.gitDiffConcurrency,
    });
    const launchSession =
      options.launchSession ?? createSessionLauncher({ agyBin: config.agyBin });
    const agyExecutor = new AgyExecutor({
      agyBin: config.agyBin,
      commandRunner: options.commandRunner,
      launchSession,
      timeoutMs: config.agyCommandTimeoutMs,
    });

    const app = createApp(store, activeApprovalQueue, {
      agyBin: config.agyBin,
      launchSession,
      gitDiffExecutor,
      agyExecutor,
      commandRunner: options.commandRunner,
      shutdownSignal: shutdownController.signal,
    });
    const httpServer = createAdaptorServer({
      fetch: app.fetch,
    }) as HttpServer;
    httpServer.requestTimeout = 0;

    activeWsHub.attach(httpServer, API_ROUTES.ws, () => store.getSnapshot());

    let runtimeInfo: DaemonRuntimeInfo | undefined;
    let listenPromise: Promise<void> | undefined;
    let startPromise: Promise<DaemonRuntimeInfo> | undefined;
    let stopped = false;
    let stopPromise: Promise<void> | undefined;
    const isStopped = (): boolean => stopped;

    const stop = (): Promise<void> => {
      if (stopPromise) {
        return stopPromise;
      }
      stopped = true;
      stopPromise = (async () => {
        if (listenPromise) {
          await listenPromise.catch(() => undefined);
        }

        let firstError: unknown;
        try {
          shutdownController.abort();
          watchdog.stop();
          activeApprovalQueue.shutdown();
          try {
            await gitProbeScheduler.stop();
          } catch (error) {
            firstError ??= error;
          }
          try {
            await activeWsHub.close();
          } catch (error) {
            firstError ??= error;
          }

          if (httpServer.listening) {
            try {
              await closeHttpServer(httpServer);
            } catch (error) {
              firstError ??= error;
            }
          }
        } finally {
          try {
            db.close();
          } catch (error) {
            firstError ??= error;
          }
        }

        if (firstError !== undefined) {
          throw toError(firstError);
        }
      })();

      return stopPromise;
    };

    const start = async (): Promise<DaemonRuntimeInfo> => {
      if (stopped) {
        throw new Error('Cannot start a daemon server that has been stopped');
      }
      if (runtimeInfo) {
        return runtimeInfo;
      }
      if (startPromise) {
        return await startPromise;
      }

      const currentStart = (async (): Promise<DaemonRuntimeInfo> => {
        try {
          listenPromise = new Promise<void>((resolve, reject) => {
            const cleanup = (): void => {
              httpServer.off('error', onError);
              httpServer.off('listening', onListening);
            };
            const onError = (error: Error): void => {
              cleanup();
              reject(error);
            };
            const onListening = (): void => {
              cleanup();
              resolve();
            };

            httpServer.once('error', onError);
            httpServer.once('listening', onListening);
            try {
              httpServer.listen(config.port, config.host);
            } catch (error) {
              cleanup();
              reject(toError(error));
            }
          });

          try {
            await listenPromise;
          } finally {
            listenPromise = undefined;
          }

          if (isStopped()) {
            throw new Error(
              'Cannot start a daemon server that has been stopped',
            );
          }

          const address = httpServer.address();
          if (!address || typeof address === 'string') {
            throw new Error('Daemon server did not bind to an IP/port');
          }

          const boundPort = address.port;
          const info: DaemonRuntimeInfo = {
            host: config.host,
            port: boundPort,
            baseUrl: getDaemonBaseUrl(config.host, boundPort),
            wsUrl: getDaemonWsUrl(config.host, boundPort, API_ROUTES.ws),
          };
          watchdog.start();
          gitProbeScheduler.start();
          runtimeInfo = info;
          return info;
        } catch (error) {
          if (!isStopped()) {
            try {
              await stop();
            } catch (stopError) {
              console.warn(
                '[daemon] Error during failed start cleanup:',
                stopError,
              );
            }
          }
          throw error;
        } finally {
          startPromise = undefined;
        }
      })();

      startPromise = currentStart;
      return await currentStart;
    };

    return {
      config,
      store,
      approvalQueue: activeApprovalQueue,
      gitProbeScheduler,
      gitDiffExecutor,
      agyExecutor,
      start,
      stop,
    };
  } catch (error) {
    approvalQueue?.shutdown();
    db.close();
    void wsHub?.close().catch(() => undefined);
    throw error;
  }
}
