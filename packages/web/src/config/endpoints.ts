import { API_ROUTES, getDaemonBaseUrl, getDaemonWsUrl } from '@agy-deck/shared';

function readEnvString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Returns the default API base URL for the web dashboard client. */
export function getDefaultApiBaseUrl(): string {
  return getDaemonBaseUrl();
}

/** Returns the default WebSocket URL for the web dashboard client. */
export function getDefaultWsUrl(): string {
  return getDaemonWsUrl();
}

/**
 * Resolves the daemon HTTP base URL for API requests.
 * Uses an explicit override or `VITE_DAEMON_BASE_URL` when set, same-origin
 * `''` in HTTP(S) browser environments (for Vite proxy), and falls back to the
 * loopback daemon origin in non-browser/Node environments.
 */
export function resolveApiBaseUrl(override?: string): string {
  const configured =
    readEnvString(override) ??
    readEnvString(import.meta.env.VITE_DAEMON_BASE_URL);
  if (configured !== undefined) {
    return configured.replace(/\/+$/, '');
  }

  if (
    typeof window !== 'undefined' &&
    (window.location.protocol === 'http:' ||
      window.location.protocol === 'https:')
  ) {
    return '';
  }

  return getDefaultApiBaseUrl();
}

/**
 * Resolves the daemon WebSocket URL.
 * Uses an explicit override or `VITE_DAEMON_WS_URL` when set, same-origin
 * `ws(s)://<host>/ws` in HTTP(S) browser environments, and falls back to the
 * loopback daemon WS URL in non-browser/Node environments.
 */
export function resolveWsUrl(override?: string): string {
  const configured =
    readEnvString(override) ??
    readEnvString(import.meta.env.VITE_DAEMON_WS_URL);
  if (configured !== undefined) {
    return configured;
  }

  if (
    typeof window !== 'undefined' &&
    (window.location.protocol === 'http:' ||
      window.location.protocol === 'https:')
  ) {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}${API_ROUTES.ws}`;
  }

  return getDefaultWsUrl();
}
