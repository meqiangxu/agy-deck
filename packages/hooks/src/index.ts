import { getDaemonBaseUrl } from '@agy-deck/shared';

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

export {
  DEFAULT_MAX_STDIN_BYTES,
  type ParsedStatusInput,
  type StatusDisplayInfo,
  type StatusReporterOptions,
  type StatusReporterResult,
  type StatusTransport,
  formatStatusLine,
  parseStatusInput,
  postStatusToDaemon,
  readStdin,
  resolveStatusEndpoint,
  resolveStatusTimeoutMs,
  runStatusReporter,
} from './status-reporter.js';
export {
  type HookBinPaths,
  type HookSetupOptions,
  type HookSetupSnippets,
  type HooksPreToolUseSnippet,
  type SettingsStatusLineSnippet,
  buildHookConfigSnippets,
  formatSetupInstructions,
  resolveHookBinPaths,
} from './setup.js';
