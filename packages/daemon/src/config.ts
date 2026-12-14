import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS,
  type DaemonEndpointConfig,
  getDaemonBaseUrl,
} from '@agy-deck/shared';

export const DEFAULT_WATCHDOG_INTERVAL_MS = 1_000;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const LOOPBACK_ORIGIN_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Validates that an Origin header strictly represents a loopback HTTP origin
 * (`http://localhost`, `http://127.0.0.1`, or `http://[::1]`).
 */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (
      url.origin === origin &&
      url.protocol === 'http:' &&
      LOOPBACK_ORIGIN_HOSTNAMES.has(url.hostname)
    );
  } catch {
    return false;
  }
}

/** Runtime network configuration for the local agy-deck daemon. */
export interface DaemonRuntimeConfig extends DaemonEndpointConfig {
  baseUrl: string;
}

/** Runtime network details returned after the daemon HTTP/WS server binds. */
export interface DaemonRuntimeInfo extends DaemonRuntimeConfig {
  wsUrl: string;
}

/** Resolved configuration for running the daemon server. */
export interface DaemonConfig {
  host: string;
  port: number;
  dbPath: string;
  projectsCachePath: string;
  heartbeatIdleTimeoutMs: number;
  watchdogIntervalMs: number;
}

/** Programmatic overrides for creating a daemon server instance. */
export interface DaemonServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  projectsCachePath?: string;
  heartbeatIdleTimeoutMs?: number;
  watchdogIntervalMs?: number;
  approvalTimeoutMs?: number;
  now?: () => number;
}

/** Returns the default runtime host, port, and base URL for the daemon. */
export function getDefaultDaemonConfig(): DaemonRuntimeConfig {
  return {
    host: DEFAULT_DAEMON_HOST,
    port: DEFAULT_DAEMON_PORT,
    baseUrl: getDaemonBaseUrl(),
  };
}

function parseIntegerOption(
  raw: string | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new RangeError(`Invalid ${name}: "${raw}"`);
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new RangeError(`Invalid ${name}: ${raw}`);
  }
  return parsed;
}

function validateLoopbackHost(host: string): string {
  const trimmed = host.trim();
  const normalized = trimmed.toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw new RangeError(
      `Daemon host must be a loopback address, got "${host}"`,
    );
  }
  if (normalized === '[::1]') {
    return '::1';
  }
  if (normalized === 'localhost') {
    return 'localhost';
  }
  return trimmed;
}

function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`Invalid daemon port: ${String(port)}`);
  }
  return port;
}

function validatePositiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`Invalid ${name}: ${String(value)}`);
  }
  return value;
}

/** Resolves and validates daemon configuration from options and environment. */
export function resolveDaemonConfig(
  options: DaemonServerOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): DaemonConfig {
  const rawHost = options.host ?? env.AGY_DECK_HOST ?? DEFAULT_DAEMON_HOST;
  const host = validateLoopbackHost(rawHost);

  const port =
    options.port !== undefined
      ? validatePort(options.port)
      : parseIntegerOption(
          env.AGY_DECK_PORT,
          DEFAULT_DAEMON_PORT,
          'AGY_DECK_PORT',
          0,
          65535,
        );

  const defaultDbPath = path.join(os.homedir(), '.agy-deck', 'daemon.db');
  const dbPath =
    options.dbPath ??
    (env.AGY_DECK_DB_PATH && env.AGY_DECK_DB_PATH.trim().length > 0
      ? env.AGY_DECK_DB_PATH.trim()
      : defaultDbPath);

  const defaultProjectsCachePath = path.join(
    os.homedir(),
    '.gemini',
    'antigravity-cli',
    'cache',
    'projects.json',
  );
  const projectsCachePath =
    options.projectsCachePath ??
    (env.AGY_DECK_PROJECTS_CACHE_PATH &&
    env.AGY_DECK_PROJECTS_CACHE_PATH.trim().length > 0
      ? env.AGY_DECK_PROJECTS_CACHE_PATH.trim()
      : defaultProjectsCachePath);

  const heartbeatIdleTimeoutMs =
    options.heartbeatIdleTimeoutMs !== undefined
      ? validatePositiveInt(
          options.heartbeatIdleTimeoutMs,
          'heartbeatIdleTimeoutMs',
        )
      : parseIntegerOption(
          env.AGY_DECK_HEARTBEAT_IDLE_TIMEOUT_MS,
          DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS,
          'AGY_DECK_HEARTBEAT_IDLE_TIMEOUT_MS',
          1,
          Number.MAX_SAFE_INTEGER,
        );

  const watchdogIntervalMs =
    options.watchdogIntervalMs !== undefined
      ? validatePositiveInt(options.watchdogIntervalMs, 'watchdogIntervalMs')
      : parseIntegerOption(
          env.AGY_DECK_WATCHDOG_INTERVAL_MS,
          DEFAULT_WATCHDOG_INTERVAL_MS,
          'AGY_DECK_WATCHDOG_INTERVAL_MS',
          1,
          Number.MAX_SAFE_INTEGER,
        );

  return {
    host,
    port,
    dbPath,
    projectsCachePath,
    heartbeatIdleTimeoutMs,
    watchdogIntervalMs,
  };
}
