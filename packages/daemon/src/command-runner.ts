import { execFile } from 'node:child_process';

/** Options controlling a single `execFile` subprocess invocation. */
export interface RunCommandOptions {
  cwd: string;
  timeoutMs: number;
  maxBufferBytes: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

/** Successful subprocess execution result. */
export interface RunCommandSuccess {
  ok: true;
  stdout: string;
  stderr: string;
}

/** Normalized failure classification for subprocess execution. */
export type RunCommandFailureKind =
  | 'aborted'
  | 'max_buffer'
  | 'timeout'
  | 'not_found'
  | 'exit_error'
  | 'spawn_error';

/** Failed subprocess execution result. */
export interface RunCommandFailure {
  ok: false;
  kind: RunCommandFailureKind;
  code?: number | string;
  signal?: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  message: string;
}

/** Union result returned by a `CommandRunner`. */
export type RunCommandResult = RunCommandSuccess | RunCommandFailure;

/** Injectable subprocess runner interface backed by `execFile`. */
export type CommandRunner = (
  file: string,
  args: readonly string[],
  options: RunCommandOptions,
) => Promise<RunCommandResult>;

interface ExecFileError extends Error {
  code?: number | string;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
}

function classifyFailureKind(
  error: ExecFileError,
  signal?: AbortSignal,
): RunCommandFailureKind {
  if (
    signal?.aborted ||
    error.name === 'AbortError' ||
    error.code === 'ABORT_ERR'
  ) {
    return 'aborted';
  }
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return 'max_buffer';
  }
  if (error.code === 'ETIMEDOUT' || Boolean(error.killed)) {
    return 'timeout';
  }
  if (error.code === 'ENOENT') {
    return 'not_found';
  }
  if (
    typeof error.code === 'number' ||
    (error.signal !== undefined && error.signal !== null)
  ) {
    return 'exit_error';
  }
  return 'spawn_error';
}

/**
 * Runs a subprocess strictly via `node:child_process`'s `execFile` (never a
 * shell), classifying failures in deterministic precedence order.
 */
export const execFileCommandRunner: CommandRunner = (
  file,
  args,
  options,
): Promise<RunCommandResult> => {
  if (options.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      kind: 'aborted',
      stdout: '',
      stderr: '',
      message: 'Command aborted',
    });
  }

  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBufferBytes,
        encoding: 'utf8',
        windowsHide: true,
        signal: options.signal,
        env: options.env,
      },
      (error, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : '';
        const err = typeof stderr === 'string' ? stderr : '';
        if (!error) {
          resolve({ ok: true, stdout: out, stderr: err });
          return;
        }

        const execError = error as ExecFileError;
        const failure: RunCommandFailure = {
          ok: false,
          kind: classifyFailureKind(execError, options.signal),
          stdout: out,
          stderr: err,
          message: error.message,
        };
        if (execError.code !== undefined) {
          failure.code = execError.code;
        }
        if (execError.signal !== undefined) {
          failure.signal = execError.signal;
        }
        resolve(failure);
      },
    );
  });
};
