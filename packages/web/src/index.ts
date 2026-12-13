import { getDaemonBaseUrl } from '@agy-deck/shared';

/** Returns the default API base URL for the web dashboard client. */
export function getDefaultApiBaseUrl(): string {
  return getDaemonBaseUrl();
}
