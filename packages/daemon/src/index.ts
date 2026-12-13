import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  type DaemonEndpointConfig,
  getDaemonBaseUrl,
} from '@agy-deck/shared';

/** Runtime network configuration for the local agy-deck daemon. */
export interface DaemonRuntimeConfig extends DaemonEndpointConfig {
  baseUrl: string;
}

/** Returns the default runtime host, port, and base URL for the daemon. */
export function getDefaultDaemonConfig(): DaemonRuntimeConfig {
  return {
    host: DEFAULT_DAEMON_HOST,
    port: DEFAULT_DAEMON_PORT,
    baseUrl: getDaemonBaseUrl(),
  };
}
