import http from 'node:http';
import {
  API_ROUTES,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_STATUS_REPORT_TIMEOUT_MS,
  getDaemonBaseUrl,
  type IngestStatusRequest,
} from '@agy-deck/shared';
import { resolveDaemonEndpoint } from '../endpoint.js';

/**
 * Resolves the daemon status ingest endpoint from options or environment
 * variables, falling back silently to the default endpoint if malformed.
 */
export function resolveStatusEndpoint(options?: {
  baseUrl?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = options?.env ?? process.env;
  const defaultEndpoint = resolveDaemonEndpoint(API_ROUTES.ingestStatus);

  try {
    const explicitUrl = options?.baseUrl?.trim();
    if (explicitUrl) {
      return resolveDaemonEndpoint(API_ROUTES.ingestStatus, explicitUrl);
    }

    const envUrl = env.AGY_DECK_DAEMON_URL?.trim();
    if (envUrl) {
      return resolveDaemonEndpoint(API_ROUTES.ingestStatus, envUrl);
    }

    const rawHost = env.AGY_DECK_HOST?.trim();
    const rawPort = env.AGY_DECK_PORT?.trim();
    if (rawHost || rawPort) {
      const host =
        rawHost && rawHost.length > 0 ? rawHost : DEFAULT_DAEMON_HOST;
      const port = rawPort ? Number(rawPort) : DEFAULT_DAEMON_PORT;
      const baseUrl = getDaemonBaseUrl(host, port);
      return resolveDaemonEndpoint(API_ROUTES.ingestStatus, baseUrl);
    }
  } catch {
    return defaultEndpoint;
  }

  return defaultEndpoint;
}

/**
 * Resolves the status-reporter HTTP timeout in milliseconds, falling back to
 * {@link DEFAULT_STATUS_REPORT_TIMEOUT_MS} when unset or invalid.
 */
export function resolveStatusTimeoutMs(options?: {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}): number {
  if (
    options?.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
  ) {
    return Math.max(1, Math.floor(options.timeoutMs));
  }

  const rawEnv = (options?.env ?? process.env).AGY_DECK_STATUS_TIMEOUT_MS;
  if (rawEnv !== undefined) {
    const parsed = Number(rawEnv.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(1, Math.floor(parsed));
    }
  }

  return DEFAULT_STATUS_REPORT_TIMEOUT_MS;
}

/**
 * Sends a status payload to the local daemon using `node:http` (or lazy
 * `node:https`) with a strict wall-clock timeout. Never rejects or logs.
 */
export async function postStatusToDaemon(
  payload: IngestStatusRequest,
  options?: { endpoint?: string; timeoutMs?: number },
): Promise<boolean> {
  let targetUrl: URL;
  try {
    targetUrl = new URL(options?.endpoint ?? resolveStatusEndpoint());
  } catch {
    return false;
  }

  const timeoutMs = resolveStatusTimeoutMs({ timeoutMs: options?.timeoutMs });
  const body = JSON.stringify(payload);

  let requester: typeof http.request;
  if (targetUrl.protocol === 'https:') {
    const httpsModule = await import('node:https');
    requester = httpsModule.default.request;
  } else if (targetUrl.protocol === 'http:') {
    requester = http.request;
  } else {
    return false;
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let req: http.ClientRequest | undefined;

    const finish = (ok: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };

    const timer = setTimeout(() => {
      req?.destroy();
      finish(false);
    }, timeoutMs);

    try {
      req = requester(
        targetUrl,
        {
          method: 'POST',
          agent: false,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(body)),
            Connection: 'close',
          },
        },
        (res) => {
          res.resume();
          const status = res.statusCode ?? 0;
          finish(status >= 200 && status < 300);
        },
      );

      req.on('error', () => {
        finish(false);
      });

      req.end(body);
    } catch {
      finish(false);
    }
  });
}
