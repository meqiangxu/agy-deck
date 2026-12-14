import { formatStatusLine } from './status-reporter/format.js';
import { parseStatusInput } from './status-reporter/parse.js';
import { DEFAULT_MAX_STDIN_BYTES, readStdin } from './status-reporter/stdin.js';
import {
  postStatusToDaemon,
  resolveStatusEndpoint,
  resolveStatusTimeoutMs,
} from './status-reporter/transport.js';
import {
  type StatusReporterOptions,
  type StatusReporterResult,
} from './status-reporter/types.js';

export { formatStatusLine } from './status-reporter/format.js';
export { parseStatusInput } from './status-reporter/parse.js';
export { DEFAULT_MAX_STDIN_BYTES, readStdin } from './status-reporter/stdin.js';
export {
  postStatusToDaemon,
  resolveStatusEndpoint,
  resolveStatusTimeoutMs,
} from './status-reporter/transport.js';
export {
  type ParsedStatusInput,
  type StatusDisplayInfo,
  type StatusReporterOptions,
  type StatusReporterResult,
  type StatusTransport,
} from './status-reporter/types.js';

/**
 * Runs the status-reporter pipeline: reads stdin, prints a sanitized terminal
 * statusLine to stdout, and posts valid payloads to the daemon.
 */
export async function runStatusReporter(
  options?: StatusReporterOptions,
): Promise<StatusReporterResult> {
  const stdin = options?.stdin ?? process.stdin;
  const stdout = options?.stdout ?? process.stdout;
  const env = options?.env ?? process.env;
  const cwd = options?.cwd ?? process.cwd();
  const maxStdinBytes = options?.maxStdinBytes ?? DEFAULT_MAX_STDIN_BYTES;
  const transport = options?.transport ?? postStatusToDaemon;

  const rawInput = await readStdin(stdin, maxStdinBytes);
  const parsed = parseStatusInput(rawInput, cwd, env);
  const statusLine = formatStatusLine(parsed.display);

  try {
    stdout.write(`${statusLine}\n`);
  } catch {
    // Ignore stdout write errors to keep hook execution non-blocking.
  }

  let posted = false;
  if (parsed.ingestPayload !== null) {
    const endpoint = resolveStatusEndpoint({
      ...(options?.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      env,
    });
    const timeoutMs = resolveStatusTimeoutMs({
      ...(options?.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
      env,
    });
    posted = await transport(parsed.ingestPayload, { endpoint, timeoutMs });
  }

  return { statusLine, posted, parsed };
}
