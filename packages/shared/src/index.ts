export const DEFAULT_DAEMON_HOST = '127.0.0.1';
export const DEFAULT_DAEMON_PORT = 4099;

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

  try {
    const url = new URL(`http://${trimmedHost}:${String(port)}`);
    return url.origin;
  } catch {
    throw new RangeError(`Invalid daemon host: "${host}"`);
  }
}
