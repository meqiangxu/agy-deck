import { pathToFileURL } from 'node:url';
import { type DaemonServerOptions } from './config.js';
import { createDaemonServer } from './server.js';

/** Starts the daemon from process environment and handles shutdown signals. */
export async function startDaemonFromCli(
  options: DaemonServerOptions = {},
): Promise<void> {
  const server = createDaemonServer(options);
  let info;
  try {
    info = await server.start();
  } catch (error) {
    try {
      await server.stop();
    } catch (stopError) {
      console.warn('[daemon] Error during failed startup cleanup:', stopError);
    }
    throw error;
  }

  console.log(
    `[daemon] Listening on ${info.baseUrl} (WebSocket: ${info.wsUrl})`,
  );

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[daemon] Received ${signal}, shutting down...`);
    void server
      .stop()
      .then(() => {
        process.exit(0);
      })
      .catch((error: unknown) => {
        console.error('[daemon] Error during shutdown:', error);
        process.exit(1);
      });
  };

  process.once('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    shutdown('SIGTERM');
  });
}

const entryUrl = process.argv[1]
  ? pathToFileURL(process.argv[1]).href
  : undefined;

if (entryUrl === import.meta.url) {
  void startDaemonFromCli().catch((error: unknown) => {
    console.error('[daemon] Failed to start:', error);
    process.exit(1);
  });
}
