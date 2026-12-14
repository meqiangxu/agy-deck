export const DEFAULT_DAEMON_HOST = '127.0.0.1';
export const DEFAULT_DAEMON_PORT = 4099;
export const DEFAULT_DAEMON_WS_PATH = '/ws';

export const DEFAULT_STATUS_REPORT_TIMEOUT_MS = 200;
export const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000;
export const DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS = 15_000;
export const DEFAULT_GIT_PROBE_INTERVAL_MS = 5_000;
export const AGY_DECK_SESSION_ID_ENV = 'AGY_DECK_SESSION_ID';

/**
 * Returns true if `value` contains any ASCII control character
 * (`0x00-0x1F` or `0x7F`).
 */
export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Zero-Zod session ID validator/normalizer for lightweight hooks bundles.
 * Trims outer whitespace and returns `null` if empty, starts with `-`, or
 * contains ASCII control characters.
 */
export function normalizeSessionId(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith('-') ||
    hasControlChars(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

const UNIX_SECONDS_MIN = 1_000_000_000;
const UNIX_SECONDS_MAX_EXCLUSIVE = 100_000_000_000;

/**
 * Normalizes a non-negative Unix timestamp to milliseconds.
 * Converts Unix-seconds values in [1e9, 1e11) to milliseconds while leaving
 * millisecond timestamps and small synthetic test timestamps untouched.
 */
export function normalizeTimestampMs(timestamp: number): number {
  if (timestamp >= UNIX_SECONDS_MIN && timestamp < UNIX_SECONDS_MAX_EXCLUSIVE) {
    return timestamp * 1_000;
  }
  return timestamp;
}

/** Static HTTP and WebSocket route patterns exposed by the local daemon. */
export const API_ROUTES = {
  ingestStatus: '/api/ingest/status',
  approvalsWait: '/api/approvals/wait',
  approvalDecide: '/api/approvals/:id/decide',
  sessions: '/api/sessions',
  sessionDiff: '/api/sessions/:id/diff',
  sessionReply: '/api/sessions/:id/reply',
  sessionHandoff: '/api/sessions/:id/handoff',
  sessionArchive: '/api/sessions/:id/archive',
  debugMock: '/api/debug/mock',
  ws: DEFAULT_DAEMON_WS_PATH,
} as const;

/** Host and port configuration for the local agy-deck daemon. */
export interface DaemonEndpointConfig {
  host: string;
  port: number;
}

/** Builds and validates the HTTP base URL for the local daemon. */
export function getDaemonBaseUrl(
  host: string = DEFAULT_DAEMON_HOST,
  port: number = DEFAULT_DAEMON_PORT,
): string {
  const trimmedHost = host.trim();
  if (
    trimmedHost.length === 0 ||
    /\s/.test(trimmedHost) ||
    trimmedHost.includes('://') ||
    /[/?#@\\]/.test(trimmedHost)
  ) {
    throw new RangeError(`Invalid daemon host: "${host}"`);
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`Invalid daemon port: ${String(port)}`);
  }

  const hostForUrl =
    trimmedHost.includes(':') &&
    !(trimmedHost.startsWith('[') && trimmedHost.endsWith(']'))
      ? `[${trimmedHost}]`
      : trimmedHost;

  try {
    const url = new URL(`http://${hostForUrl}:${String(port)}`);
    return url.origin;
  } catch {
    throw new RangeError(`Invalid daemon host: "${host}"`);
  }
}

/** Builds and validates the WebSocket URL for the local daemon. */
export function getDaemonWsUrl(
  host: string = DEFAULT_DAEMON_HOST,
  port: number = DEFAULT_DAEMON_PORT,
  path: string = DEFAULT_DAEMON_WS_PATH,
): string {
  const baseUrl = getDaemonBaseUrl(host, port);
  if (
    path.length === 0 ||
    !path.startsWith('/') ||
    /\s/.test(path) ||
    path.includes('//') ||
    path.includes('://') ||
    /[\\?#]/.test(path)
  ) {
    throw new RangeError(`Invalid daemon WebSocket path: "${path}"`);
  }

  try {
    const url = new URL(path, baseUrl);
    return url.href.replace(/^http:/, 'ws:');
  } catch {
    throw new RangeError(`Invalid daemon WebSocket path: "${path}"`);
  }
}

/**
 * Trims outer whitespace to match `sessionIdSchema` / `approvalIdSchema`
 * normalization before URL-encoding a route parameter.
 */
function encodeRouteParam(value: string, paramName: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new RangeError(`Invalid ${paramName}: must not be empty`);
  }
  return encodeURIComponent(trimmed);
}

/** Builds the approval decision route path for a specific approval ID. */
export function getApprovalDecidePath(approvalId: string): string {
  return `/api/approvals/${encodeRouteParam(approvalId, 'approvalId')}/decide`;
}

/** Builds the session diff route path for a specific session ID. */
export function getSessionDiffPath(sessionId: string): string {
  return `/api/sessions/${encodeRouteParam(sessionId, 'sessionId')}/diff`;
}

/** Builds the session quick-reply route path for a specific session ID. */
export function getSessionReplyPath(sessionId: string): string {
  return `/api/sessions/${encodeRouteParam(sessionId, 'sessionId')}/reply`;
}

/** Builds the session handoff route path for a specific session ID. */
export function getSessionHandoffPath(sessionId: string): string {
  return `/api/sessions/${encodeRouteParam(sessionId, 'sessionId')}/handoff`;
}

/** Builds the session archive route path for a specific session ID. */
export function getSessionArchivePath(sessionId: string): string {
  return `/api/sessions/${encodeRouteParam(sessionId, 'sessionId')}/archive`;
}
