import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  getDaemonBaseUrl,
} from '@agy-deck/shared';

/**
 * Resolves a daemon API endpoint path against the configured or default base
 * URL.
 */
export function resolveDaemonEndpoint(
  pathname: string,
  baseUrl?: string,
): string {
  const trimmedPath = pathname.trim();
  if (
    trimmedPath.length === 0 ||
    /\s/.test(trimmedPath) ||
    trimmedPath.startsWith('//') ||
    trimmedPath.includes('://') ||
    trimmedPath.includes('\\')
  ) {
    throw new RangeError(`Invalid daemon endpoint pathname: "${pathname}"`);
  }

  const resolvedBase = baseUrl ?? getDaemonBaseUrl();
  let parsedBase: URL;
  try {
    parsedBase = new URL(resolvedBase);
  } catch {
    throw new RangeError(`Invalid daemon base URL: "${resolvedBase}"`);
  }

  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw new RangeError(
      `Unsupported daemon base URL protocol: "${parsedBase.protocol}"`,
    );
  }

  const normalizedPath = trimmedPath.startsWith('/')
    ? trimmedPath
    : `/${trimmedPath}`;
  const targetUrl = new URL(normalizedPath, parsedBase);
  if (targetUrl.origin !== parsedBase.origin) {
    throw new RangeError(
      `Endpoint pathname must stay within base origin: "${pathname}"`,
    );
  }

  return targetUrl.toString();
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

function ensureLoopbackEndpoint(endpoint: string, fallback: string): string {
  try {
    const parsed = new URL(endpoint);
    return isLoopbackHostname(parsed.hostname) ? endpoint : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Resolves a daemon API route from explicit `baseUrl` or environment variables
 * (`AGY_DECK_DAEMON_URL`, `AGY_DECK_HOST`, `AGY_DECK_PORT`), falling back
 * silently to the default loopback endpoint if malformed or non-local.
 */
export function resolveDaemonRouteEndpoint(
  pathname: string,
  options?: { baseUrl?: string; env?: NodeJS.ProcessEnv },
): string {
  const env = options?.env ?? process.env;
  const defaultEndpoint = resolveDaemonEndpoint(pathname);

  try {
    const explicitUrl = options?.baseUrl?.trim();
    if (explicitUrl) {
      return ensureLoopbackEndpoint(
        resolveDaemonEndpoint(pathname, explicitUrl),
        defaultEndpoint,
      );
    }

    const envUrl = env.AGY_DECK_DAEMON_URL?.trim();
    if (envUrl) {
      return ensureLoopbackEndpoint(
        resolveDaemonEndpoint(pathname, envUrl),
        defaultEndpoint,
      );
    }

    const rawHost = env.AGY_DECK_HOST?.trim();
    const rawPort = env.AGY_DECK_PORT?.trim();
    if (rawHost || rawPort) {
      const host =
        rawHost && rawHost.length > 0 ? rawHost : DEFAULT_DAEMON_HOST;
      const port = rawPort ? Number(rawPort) : DEFAULT_DAEMON_PORT;
      const baseUrl = getDaemonBaseUrl(host, port);
      return ensureLoopbackEndpoint(
        resolveDaemonEndpoint(pathname, baseUrl),
        defaultEndpoint,
      );
    }
  } catch {
    return defaultEndpoint;
  }

  return defaultEndpoint;
}
