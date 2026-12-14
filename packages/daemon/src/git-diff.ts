import fs from 'node:fs';
import path from 'node:path';
import { type SessionDiffResponse, type UntrackedFile } from '@agy-deck/shared';
import {
  type CommandRunner,
  type RunCommandFailure,
  type RunCommandOptions,
  execFileCommandRunner,
} from './command-runner.js';
import {
  DEFAULT_GIT_DIFF_CONCURRENCY,
  DEFAULT_GIT_DIFF_MAX_BUFFER_BYTES,
  DEFAULT_GIT_DIFF_TIMEOUT_MS,
  DEFAULT_UNTRACKED_MAX_FILES,
  DEFAULT_UNTRACKED_MAX_FILE_BYTES,
  DEFAULT_UNTRACKED_MAX_TOTAL_BYTES,
} from './config.js';
import {
  buildGitEnv,
  parseGitStatusPorcelainV2Detailed,
} from './git-prober.js';

/** Machine-readable error codes thrown by `GitDiffExecutor`. */
export type GitDiffErrorCode =
  | 'INVALID_CWD'
  | 'NOT_A_GIT_REPO'
  | 'REQUEST_ABORTED'
  | 'COMMAND_TIMEOUT'
  | 'DIFF_TOO_LARGE'
  | 'GIT_EXEC_ERROR';

/** Structured error thrown when collecting a session's Git diff fails. */
export class GitDiffError extends Error {
  readonly code: GitDiffErrorCode;

  constructor(code: GitDiffErrorCode, message: string) {
    super(message);
    this.name = 'GitDiffError';
    this.code = code;
  }
}

/** Configuration options for `GitDiffExecutor`. */
export interface GitDiffExecutorOptions {
  commandRunner?: CommandRunner;
  timeoutMs?: number;
  maxBufferBytes?: number;
  maxUntrackedFileBytes?: number;
  maxUntrackedTotalBytes?: number;
  maxUntrackedFiles?: number;
  concurrency?: number;
}

/** Per-request options for `GitDiffExecutor.getSessionDiff`. */
export interface GetSessionDiffOptions {
  signal?: AbortSignal;
}

const EMPTY_TREE_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const EMPTY_TREE_SHA256 =
  '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';

interface SlotWaiter {
  settled: boolean;
  resolve: () => void;
  reject: (error: GitDiffError) => void;
  cleanup: () => void;
}

interface DiffWaiter {
  settled: boolean;
  resolve: (value: SessionDiffResponse) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

interface InFlightDiffJob {
  controller: AbortController;
  waiters: Set<DiffWaiter>;
}

function buildGitDiffArgs(target: string): string[] {
  return [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'diff.noprefix=false',
    '-c',
    'diff.mnemonicPrefix=false',
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    target,
  ];
}

function cloneSessionDiffResponse(
  response: SessionDiffResponse,
): SessionDiffResponse {
  return {
    sessionId: response.sessionId,
    diff: response.diff,
    dirtyFiles: [...response.dirtyFiles],
    untrackedFiles: response.untrackedFiles.map((file) => ({ ...file })),
  };
}

function isContainedWithin(rootDir: string, targetPath: string): boolean {
  const relative = path.relative(rootDir, targetPath);
  return (
    relative.length > 0 &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function isUnbornHeadError(failure: RunCommandFailure): boolean {
  return (
    failure.kind === 'exit_error' &&
    failure.code === 128 &&
    /(?:unknown revision|bad revision|ambiguous argument ['"]?HEAD['"]?)/i.test(
      failure.stderr,
    )
  );
}

function isNotGitRepoFailure(failure: RunCommandFailure): boolean {
  return (
    failure.kind === 'exit_error' &&
    failure.code === 128 &&
    /not a git repository/i.test(failure.stderr)
  );
}

function mapGitFailureToError(
  failure: RunCommandFailure,
  context: string,
): GitDiffError {
  switch (failure.kind) {
    case 'aborted':
      return new GitDiffError('REQUEST_ABORTED', `${context} aborted`);
    case 'timeout':
      return new GitDiffError('COMMAND_TIMEOUT', `${context} timed out`);
    case 'max_buffer':
      return new GitDiffError(
        'DIFF_TOO_LARGE',
        `${context} exceeded maximum output buffer`,
      );
    case 'not_found':
      return new GitDiffError('GIT_EXEC_ERROR', 'git executable not found');
    case 'exit_error':
    case 'spawn_error': {
      if (isNotGitRepoFailure(failure)) {
        return new GitDiffError(
          'NOT_A_GIT_REPO',
          'Session directory is not a Git repository',
        );
      }
      const detail = failure.stderr.trim() || failure.message;
      return new GitDiffError('GIT_EXEC_ERROR', `${context} failed: ${detail}`);
    }
  }
}

function expectedUtf8SequenceLength(leadByte: number): number {
  if (leadByte < 0x80) {
    return 1;
  }
  if ((leadByte & 0xe0) === 0xc0) {
    return 2;
  }
  if ((leadByte & 0xf0) === 0xe0) {
    return 3;
  }
  if ((leadByte & 0xf8) === 0xf0) {
    return 4;
  }
  return 1;
}

function trimUtf8Boundary(buf: Buffer, maxLen: number): number {
  if (maxLen <= 0) {
    return 0;
  }
  let start = maxLen - 1;
  let continuationCount = 0;
  while (
    start >= 0 &&
    continuationCount < 3 &&
    ((buf[start] ?? 0) & 0xc0) === 0x80
  ) {
    start -= 1;
    continuationCount += 1;
  }
  if (start < 0) {
    return 0;
  }
  const leadByte = buf[start] ?? 0;
  if ((leadByte & 0xc0) === 0x80) {
    return start;
  }
  const expectedLen = expectedUtf8SequenceLength(leadByte);
  if (start + expectedLen > maxLen) {
    return start;
  }
  return maxLen;
}

async function readUntrackedFile(
  worktreeRoot: string,
  relativePath: string,
  maxFileBytes: number,
  remainingTotalBytes: number,
): Promise<{ entry: UntrackedFile; bytesConsumed: number } | undefined> {
  const candidatePath = path.resolve(worktreeRoot, ...relativePath.split('/'));
  if (!isContainedWithin(worktreeRoot, candidatePath)) {
    return undefined;
  }

  let lstat: fs.Stats;
  try {
    lstat = await fs.promises.lstat(candidatePath);
  } catch {
    return undefined;
  }

  let filePathToOpen = candidatePath;
  if (lstat.isSymbolicLink()) {
    let realTarget: string;
    try {
      realTarget = await fs.promises.realpath(candidatePath);
    } catch {
      return undefined;
    }
    if (!isContainedWithin(worktreeRoot, realTarget)) {
      return undefined;
    }
    try {
      const targetStat = await fs.promises.stat(realTarget);
      if (!targetStat.isFile()) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    filePathToOpen = realTarget;
  } else if (!lstat.isFile()) {
    return undefined;
  }

  const byteBudget = Math.min(maxFileBytes, remainingTotalBytes);
  if (byteBudget <= 0) {
    return {
      entry: { path: relativePath, truncated: true },
      bytesConsumed: 0,
    };
  }

  const readBuffer = Buffer.allocUnsafe(byteBudget + 1);
  let bytesRead = 0;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePathToOpen, 'r');
    const result = await handle.read(readBuffer, 0, byteBudget + 1, 0);
    bytesRead = result.bytesRead;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }

  const inspectLength = Math.min(bytesRead, byteBudget);
  if (readBuffer.subarray(0, inspectLength).includes(0)) {
    return {
      entry: { path: relativePath, binary: true },
      bytesConsumed: 0,
    };
  }

  const truncated = bytesRead > byteBudget;
  const sliceLength = truncated
    ? trimUtf8Boundary(readBuffer, byteBudget)
    : bytesRead;
  const content = readBuffer.subarray(0, sliceLength).toString('utf8');

  const entry: UntrackedFile = {
    path: relativePath,
    content,
  };
  if (truncated) {
    entry.truncated = true;
  }

  return { entry, bytesConsumed: sliceLength };
}

/**
 * Safely collects unified Git diffs and bounded untracked file contents for a
 * session working directory using `execFile('git', ...)`.
 */
export class GitDiffExecutor {
  private readonly commandRunner: CommandRunner;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly maxUntrackedFileBytes: number;
  private readonly maxUntrackedTotalBytes: number;
  private readonly maxUntrackedFiles: number;
  private readonly concurrency: number;
  private activeJobs = 0;
  private readonly slotWaiters: SlotWaiter[] = [];
  private readonly inFlight = new Map<string, InFlightDiffJob>();

  constructor(options: GitDiffExecutorOptions = {}) {
    const concurrency = options.concurrency ?? DEFAULT_GIT_DIFF_CONCURRENCY;
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new RangeError(
        `Invalid GitDiffExecutor concurrency: ${String(concurrency)}`,
      );
    }
    this.commandRunner = options.commandRunner ?? execFileCommandRunner;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_GIT_DIFF_TIMEOUT_MS;
    this.maxBufferBytes =
      options.maxBufferBytes ?? DEFAULT_GIT_DIFF_MAX_BUFFER_BYTES;
    this.maxUntrackedFileBytes =
      options.maxUntrackedFileBytes ?? DEFAULT_UNTRACKED_MAX_FILE_BYTES;
    this.maxUntrackedTotalBytes =
      options.maxUntrackedTotalBytes ?? DEFAULT_UNTRACKED_MAX_TOTAL_BYTES;
    this.maxUntrackedFiles =
      options.maxUntrackedFiles ?? DEFAULT_UNTRACKED_MAX_FILES;
    this.concurrency = concurrency;
  }

  /**
   * Collects the unified diff (`HEAD` or empty-tree for unborn repos), dirty
   * file list, and bounded untracked file previews for `cwd`.
   */
  async getSessionDiff(
    sessionId: string,
    cwd: string,
    options: GetSessionDiffOptions = {},
  ): Promise<SessionDiffResponse> {
    if (options.signal?.aborted) {
      throw new GitDiffError('REQUEST_ABORTED', 'Git diff request aborted');
    }

    const key = `${sessionId}\0${path.resolve(cwd)}`;
    const existing = this.inFlight.get(key);
    if (existing) {
      return await this.waitForJob(key, existing, options.signal);
    }

    const job: InFlightDiffJob = {
      controller: new AbortController(),
      waiters: new Set(),
    };
    this.inFlight.set(key, job);
    const promise = this.waitForJob(key, job, options.signal);
    this.startJob(key, job, sessionId, cwd);
    return await promise;
  }

  private waitForJob(
    key: string,
    job: InFlightDiffJob,
    signal?: AbortSignal,
  ): Promise<SessionDiffResponse> {
    return new Promise<SessionDiffResponse>((resolve, reject) => {
      const onAbort = (): void => {
        if (waiter.settled) {
          return;
        }
        waiter.settled = true;
        waiter.cleanup();
        job.waiters.delete(waiter);
        if (job.waiters.size === 0) {
          if (this.inFlight.get(key) === job) {
            this.inFlight.delete(key);
          }
          job.controller.abort();
        }
        reject(new GitDiffError('REQUEST_ABORTED', 'Git diff request aborted'));
      };

      const waiter: DiffWaiter = {
        settled: false,
        resolve: (value) => {
          waiter.cleanup();
          resolve(cloneSessionDiffResponse(value));
        },
        reject: (error) => {
          waiter.cleanup();
          reject(error);
        },
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort);
        },
      };

      job.waiters.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private startJob(
    key: string,
    job: InFlightDiffJob,
    sessionId: string,
    cwd: string,
  ): void {
    void (async () => {
      try {
        const result = await this.runWithSlot(job.controller.signal, () =>
          this.executeSessionDiff(sessionId, cwd, job.controller.signal),
        );
        if (this.inFlight.get(key) === job) {
          this.inFlight.delete(key);
        }
        for (const waiter of [...job.waiters]) {
          if (!waiter.settled) {
            waiter.settled = true;
            waiter.resolve(result);
          }
        }
        job.waiters.clear();
      } catch (error) {
        if (this.inFlight.get(key) === job) {
          this.inFlight.delete(key);
        }
        const err = error instanceof Error ? error : new Error(String(error));
        for (const waiter of [...job.waiters]) {
          if (!waiter.settled) {
            waiter.settled = true;
            waiter.reject(err);
          }
        }
        job.waiters.clear();
      }
    })();
  }

  private async runWithSlot<T>(
    signal: AbortSignal,
    task: () => Promise<T>,
  ): Promise<T> {
    await this.acquireSlot(signal);
    try {
      if (signal.aborted) {
        throw new GitDiffError('REQUEST_ABORTED', 'Git diff request aborted');
      }
      return await task();
    } finally {
      this.releaseSlot();
    }
  }

  private acquireSlot(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(
        new GitDiffError('REQUEST_ABORTED', 'Git diff request aborted'),
      );
    }
    if (this.activeJobs < this.concurrency) {
      this.activeJobs += 1;
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        if (waiter.settled) {
          return;
        }
        waiter.settled = true;
        const idx = this.slotWaiters.indexOf(waiter);
        if (idx !== -1) {
          this.slotWaiters.splice(idx, 1);
        }
        waiter.cleanup();
        reject(new GitDiffError('REQUEST_ABORTED', 'Git diff request aborted'));
      };

      const waiter: SlotWaiter = {
        settled: false,
        resolve: () => {
          waiter.cleanup();
          resolve();
        },
        reject: (error) => {
          waiter.cleanup();
          reject(error);
        },
        cleanup: () => {
          signal.removeEventListener('abort', onAbort);
        },
      };

      this.slotWaiters.push(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private releaseSlot(): void {
    while (this.slotWaiters.length > 0) {
      const next = this.slotWaiters.shift();
      if (next && !next.settled) {
        next.settled = true;
        next.resolve();
        return;
      }
    }
    this.activeJobs = Math.max(0, this.activeJobs - 1);
  }

  private async resolveEmptyTreeHash(
    runOptions: RunCommandOptions,
  ): Promise<string> {
    const formatRes = await this.commandRunner(
      'git',
      ['-c', 'core.fsmonitor=false', 'rev-parse', '--show-object-format'],
      runOptions,
    );
    if (!formatRes.ok) {
      throw mapGitFailureToError(formatRes, 'git rev-parse');
    }
    return formatRes.stdout.trim().toLowerCase() === 'sha256'
      ? EMPTY_TREE_SHA256
      : EMPTY_TREE_SHA1;
  }

  private async executeSessionDiff(
    sessionId: string,
    cwd: string,
    signal: AbortSignal,
  ): Promise<SessionDiffResponse> {
    if (signal.aborted) {
      throw new GitDiffError('REQUEST_ABORTED', 'Git diff request aborted');
    }

    try {
      const stat = await fs.promises.stat(cwd);
      if (!stat.isDirectory()) {
        throw new GitDiffError(
          'INVALID_CWD',
          `Session cwd is not a directory: "${cwd}"`,
        );
      }
    } catch (error) {
      if (error instanceof GitDiffError) {
        throw error;
      }
      throw new GitDiffError(
        'INVALID_CWD',
        `Session cwd does not exist: "${cwd}"`,
      );
    }

    const gitEnv = buildGitEnv(process.env);
    const runOptions: RunCommandOptions = {
      cwd,
      timeoutMs: this.timeoutMs,
      maxBufferBytes: this.maxBufferBytes,
      signal,
      env: gitEnv,
    };

    const toplevelRes = await this.commandRunner(
      'git',
      ['-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'],
      runOptions,
    );
    if (!toplevelRes.ok) {
      throw mapGitFailureToError(toplevelRes, 'git rev-parse');
    }

    const rawToplevel = toplevelRes.stdout.trim();
    if (rawToplevel.length === 0) {
      throw new GitDiffError(
        'NOT_A_GIT_REPO',
        'Session directory is not a Git repository',
      );
    }

    let worktreeRoot: string;
    try {
      worktreeRoot = await fs.promises.realpath(rawToplevel);
    } catch {
      worktreeRoot = path.resolve(rawToplevel);
    }

    const [statusRes, headDiffRes] = await Promise.all([
      this.commandRunner(
        'git',
        [
          '-c',
          'core.fsmonitor=false',
          'status',
          '--porcelain=v2',
          '-z',
          '-uall',
        ],
        runOptions,
      ),
      this.commandRunner('git', buildGitDiffArgs('HEAD'), runOptions),
    ]);

    if (!statusRes.ok) {
      throw mapGitFailureToError(statusRes, 'git status');
    }

    let diffText: string;
    if (headDiffRes.ok) {
      diffText = headDiffRes.stdout;
    } else if (isUnbornHeadError(headDiffRes)) {
      const emptyTreeHash = await this.resolveEmptyTreeHash(runOptions);
      const unbornDiffRes = await this.commandRunner(
        'git',
        buildGitDiffArgs(emptyTreeHash),
        runOptions,
      );
      if (!unbornDiffRes.ok) {
        throw mapGitFailureToError(unbornDiffRes, `git diff ${emptyTreeHash}`);
      }
      diffText = unbornDiffRes.stdout;
    } else {
      throw mapGitFailureToError(headDiffRes, 'git diff');
    }

    const parsedStatus = parseGitStatusPorcelainV2Detailed(statusRes.stdout);
    const untrackedFiles: UntrackedFile[] = [];
    let remainingTotalBytes = this.maxUntrackedTotalBytes;

    for (const relativePath of parsedStatus.untrackedPaths) {
      if (isSignalAborted(signal)) {
        throw new GitDiffError('REQUEST_ABORTED', 'Git diff request aborted');
      }
      if (untrackedFiles.length >= this.maxUntrackedFiles) {
        break;
      }
      const readResult = await readUntrackedFile(
        worktreeRoot,
        relativePath,
        this.maxUntrackedFileBytes,
        remainingTotalBytes,
      );
      if (readResult !== undefined) {
        untrackedFiles.push(readResult.entry);
        remainingTotalBytes = Math.max(
          0,
          remainingTotalBytes - readResult.bytesConsumed,
        );
      }
    }

    return {
      sessionId,
      diff: diffText,
      dirtyFiles: parsedStatus.dirtyFiles,
      untrackedFiles,
    };
  }
}
