import { parseLifecycleInput } from './lifecycle-reporter/parse.js';
import {
  type LifecycleReporterOptions,
  type LifecycleReporterResult,
} from './lifecycle-reporter/types.js';
import {
  postStatusToDaemon,
  resolveStatusEndpoint,
  resolveStatusTimeoutMs,
} from './status-reporter/transport.js';
import { DEFAULT_MAX_STDIN_BYTES, readStdin } from './stdin.js';

export {
  MAX_LIFECYCLE_TITLE_LENGTH,
  parseLifecycleInput,
  sanitizeLifecycleTitle,
} from './lifecycle-reporter/parse.js';
export {
  LIFECYCLE_HOOK_EVENTS,
  type LifecycleHookEvent,
  type LifecycleReporterOptions,
  type LifecycleReporterResult,
  type ParsedLifecycleInput,
} from './lifecycle-reporter/types.js';

function writeProtojsonToStdout(
  stdout: NodeJS.WritableStream,
  protojsonOutput: string,
): string {
  const line = `${protojsonOutput}\n`;
  const ignoreError = (): void => {
    // Ignore async stream errors (e.g., EPIPE) to keep hook non-blocking.
  };
  stdout.once('error', ignoreError);
  try {
    stdout.write(line);
  } catch {
    // Ignore synchronous write errors.
  } finally {
    setImmediate(() => {
      stdout.off('error', ignoreError);
    });
  }
  return line;
}

/**
 * Runs the lifecycle-reporter hook pipeline: reads stdin with a bounded
 * timeout, emits strict protojson to stdout, and posts lifecycle status updates
 * to the local daemon in a fail-open manner.
 */
export async function runLifecycleReporter(
  options?: LifecycleReporterOptions,
): Promise<LifecycleReporterResult> {
  const stdin = options?.stdin ?? process.stdin;
  const stdout = options?.stdout ?? process.stdout;
  const env = options?.env ?? process.env;
  const cwd = options?.cwd ?? process.cwd();
  const maxStdinBytes = options?.maxStdinBytes ?? DEFAULT_MAX_STDIN_BYTES;
  const transport = options?.transport ?? postStatusToDaemon;
  const signal = options?.signal;
  const timeoutMs = resolveStatusTimeoutMs({
    ...(options?.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
    env,
  });
  const deadline = performance.now() + timeoutMs;
  const stdinTimeoutMs =
    options?.stdinTimeoutMs !== undefined &&
    Number.isFinite(options.stdinTimeoutMs) &&
    options.stdinTimeoutMs > 0
      ? Math.max(1, Math.floor(options.stdinTimeoutMs))
      : timeoutMs;

  const stdinController = new AbortController();
  const onExternalAbort = (): void => {
    stdinController.abort();
  };
  if (signal?.aborted === true) {
    stdinController.abort();
  } else {
    signal?.addEventListener('abort', onExternalAbort, { once: true });
  }

  const stdinTimer = setTimeout(
    () => {
      stdinController.abort();
    },
    Math.min(stdinTimeoutMs, timeoutMs),
  );
  stdinTimer.unref();

  let rawInput = '';
  try {
    rawInput = await readStdin(stdin, maxStdinBytes, stdinController.signal);
  } finally {
    clearTimeout(stdinTimer);
    signal?.removeEventListener('abort', onExternalAbort);
  }

  const parsed = parseLifecycleInput(rawInput, cwd, env);
  const stdoutText = writeProtojsonToStdout(stdout, parsed.protojsonOutput);

  let posted = false;
  if (parsed.ingestPayload !== null && signal?.aborted !== true) {
    const endpoint = resolveStatusEndpoint({
      ...(options?.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      env,
    });
    const remainingMs = Math.ceil(deadline - performance.now());
    if (remainingMs > 0) {
      try {
        posted = await transport(parsed.ingestPayload, {
          endpoint,
          timeoutMs: remainingMs,
        });
      } catch {
        posted = false;
      }
    }
  }

  return { stdoutText, posted, parsed };
}
