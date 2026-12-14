import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { AGY_DECK_SESSION_ID_ENV, sessionIdSchema } from '@agy-deck/shared';
import { resolveAgyBin } from './config.js';
import { DirectoryValidationError, validateDirectory } from './directory.js';

/** Input parameters for launching a new Antigravity CLI session. */
export interface LaunchSessionParams {
  cwd: string;
  prompt: string;
  title?: string;
  sessionId?: string;
}

/** Metadata returned after spawning a new Antigravity CLI session. */
export interface LaunchSessionResult {
  sessionId: string;
  cwd: string;
  title: string;
  pid?: number;
}

/** Function signature for launching a new Antigravity CLI session. */
export type SessionLauncher = (
  params: LaunchSessionParams,
) => Promise<LaunchSessionResult>;

/** Machine-readable error codes for session launch failures. */
export type SessionLaunchErrorCode = 'INVALID_CWD' | 'LAUNCH_FAILED';

/** Error thrown when validating or spawning a new CLI session fails. */
export class SessionLaunchError extends Error {
  readonly code: SessionLaunchErrorCode;
  readonly statusCode: 400 | 502 | 503;

  constructor(
    message: string,
    code: SessionLaunchErrorCode,
    statusCode: 400 | 502 | 503,
  ) {
    super(message);
    this.name = 'SessionLaunchError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/** Options for customizing `createSessionLauncher` (primarily for tests). */
export interface CreateSessionLauncherOptions {
  agyBin?: string;
  spawnFn?: typeof spawn;
  generateId?: () => string;
  env?: NodeJS.ProcessEnv;
}

const MAX_DERIVED_TITLE_LENGTH = 80;

/**
 * Validates that a session working directory is non-empty, free of NUL bytes,
 * exists on disk, and refers to a directory.
 */
export async function validateSessionCwd(cwd: string): Promise<string> {
  try {
    return await validateDirectory(cwd, { label: 'Working directory' });
  } catch (error) {
    if (error instanceof DirectoryValidationError) {
      throw new SessionLaunchError(error.message, 'INVALID_CWD', 400);
    }
    throw error;
  }
}

/**
 * Derives a session title from an explicit title or collapses whitespace in the
 * initial prompt and truncates to 80 characters.
 */
export function deriveSessionTitle(
  prompt: string,
  explicitTitle?: string,
): string {
  const trimmedExplicit = explicitTitle?.trim();
  if (trimmedExplicit && trimmedExplicit.length > 0) {
    return trimmedExplicit;
  }

  const normalized = prompt.trim().replace(/\s+/g, ' ');
  if (normalized.length <= MAX_DERIVED_TITLE_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_DERIVED_TITLE_LENGTH - 1)}…`;
}

function noopErrorListener(): void {
  // Intentionally swallow post-spawn errors on detached child processes.
}

function getSpawnErrorCode(error: unknown): string | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return undefined;
}

/**
 * Creates a safe `SessionLauncher` that spawns `agy -p <prompt>` with
 * `shell: false`, `stdio: 'ignore'`, and `detached: true`.
 */
export function createSessionLauncher(
  options: CreateSessionLauncherOptions = {},
): SessionLauncher {
  if (options.agyBin !== undefined) {
    resolveAgyBin(options.agyBin);
  }
  const spawnFn = options.spawnFn ?? spawn;
  const generateId = options.generateId ?? randomUUID;

  return async (params: LaunchSessionParams): Promise<LaunchSessionResult> => {
    const resolvedCwd = await validateSessionCwd(params.cwd);
    const launchEnv = options.env ?? process.env;
    const agyBin = resolveAgyBin(options.agyBin, launchEnv);
    const parsedId = sessionIdSchema.safeParse(
      params.sessionId ?? generateId(),
    );
    if (!parsedId.success) {
      throw new RangeError(
        parsedId.error.issues[0]?.message ?? 'Invalid session ID',
      );
    }
    const sessionId = parsedId.data;
    const title = deriveSessionTitle(params.prompt, params.title);

    return await new Promise<LaunchSessionResult>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawnFn(agyBin, ['-p', params.prompt], {
          cwd: resolvedCwd,
          env: {
            ...launchEnv,
            [AGY_DECK_SESSION_ID_ENV]: sessionId,
          },
          shell: false,
          stdio: 'ignore',
          detached: true,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        reject(
          new SessionLaunchError(
            `Failed to launch "${agyBin}": ${message}`,
            'LAUNCH_FAILED',
            502,
          ),
        );
        return;
      }

      const cleanup = (): void => {
        child.off('spawn', onSpawn);
        child.off('error', onError);
      };

      const onError = (error: Error): void => {
        cleanup();
        const errCode = getSpawnErrorCode(error);
        const statusCode = errCode === 'ENOENT' ? 503 : 502;
        const message =
          errCode === 'ENOENT'
            ? `Antigravity CLI binary "${agyBin}" was not found`
            : `Failed to launch "${agyBin}": ${error.message}`;
        reject(new SessionLaunchError(message, 'LAUNCH_FAILED', statusCode));
      };

      const onSpawn = (): void => {
        cleanup();
        child.on('error', noopErrorListener);
        child.unref();
        resolve({
          sessionId,
          cwd: resolvedCwd,
          title,
          pid: child.pid,
        });
      };

      child.once('error', onError);
      child.once('spawn', onSpawn);
    });
  };
}
