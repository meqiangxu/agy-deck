import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_GIT_PROBE_TIMEOUT_MS } from './config.js';

export const DEFAULT_GIT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

/** Metadata for a single Git worktree from `git worktree list --porcelain`. */
export interface GitWorktreeInfo {
  path: string;
  head?: string;
  branch?: string;
  bare: boolean;
  detached: boolean;
  isMain: boolean;
  locked?: boolean;
  prunable?: boolean;
}

/** Classification of a directory Git probe attempt. */
export type GitProbeOutcomeKind = 'git' | 'not_git' | 'invalid_cwd' | 'error';

/** Structured result of probing a session working directory with Git. */
export interface GitProbeResult {
  kind: GitProbeOutcomeKind;
  cwd: string;
  isGitRepo: boolean;
  repoRoot?: string;
  worktreeRoot?: string;
  branch?: string;
  isWorktree: boolean;
  dirtyFiles: string[];
  worktrees: GitWorktreeInfo[];
  error?: string;
}

/** Options controlling a single Git directory probe. */
export interface ProbeGitOptions {
  timeoutMs?: number;
  maxBufferBytes?: number;
  signal?: AbortSignal;
}

interface ExecGitSuccess {
  ok: true;
  stdout: string;
}

interface ExecGitFailure {
  ok: false;
  code: number | string | undefined;
  stderr: string;
  message: string;
  aborted: boolean;
}

type ExecGitResult = ExecGitSuccess | ExecGitFailure;

function normalizePorcelainPath(rawPath: string): string | undefined {
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Parses `git status --porcelain -z -uall` output into sorted, deduplicated
 * repo-relative POSIX file paths.
 */
export function parseGitStatusPorcelain(stdout: string): string[] {
  const tokens = stdout.split('\0');
  const files = new Set<string>();

  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];
    if (entry === undefined || entry.length < 4) {
      continue;
    }

    const statusX = entry[0];
    const statusY = entry[1];
    if (statusX === '!' && statusY === '!') {
      continue;
    }

    const filePath = normalizePorcelainPath(entry.slice(3));
    if (filePath !== undefined) {
      files.add(filePath);
    }

    if (
      statusX === 'R' ||
      statusY === 'R' ||
      statusX === 'C' ||
      statusY === 'C'
    ) {
      index += 1;
      const origRaw = tokens[index];
      if (origRaw !== undefined) {
        const origPath = normalizePorcelainPath(origRaw);
        if (origPath !== undefined) {
          files.add(origPath);
        }
      }
    }
  }

  return [...files].sort();
}

/**
 * Parses `git worktree list --porcelain` output into structured worktree
 * metadata, marking the first valid stanza as the main worktree.
 */
export function parseGitWorktreeList(stdout: string): GitWorktreeInfo[] {
  const lines = stdout.split(/\r?\n/);
  const worktrees: GitWorktreeInfo[] = [];

  let currentPath: string | undefined;
  let head: string | undefined;
  let branch: string | undefined;
  let bare = false;
  let detached = false;
  let locked = false;
  let prunable = false;

  const flushStanza = (): void => {
    if (currentPath === undefined || currentPath.length === 0) {
      return;
    }
    const info: GitWorktreeInfo = {
      path: currentPath,
      bare,
      detached,
      isMain: worktrees.length === 0,
    };
    if (head !== undefined) {
      info.head = head;
    }
    if (branch !== undefined) {
      info.branch = branch;
    }
    if (locked) {
      info.locked = true;
    }
    if (prunable) {
      info.prunable = true;
    }
    worktrees.push(info);
    currentPath = undefined;
    head = undefined;
    branch = undefined;
    bare = false;
    detached = false;
    locked = false;
    prunable = false;
  };

  for (const line of lines) {
    if (line.length === 0) {
      flushStanza();
      continue;
    }

    if (line.startsWith('worktree ')) {
      flushStanza();
      currentPath = line.slice('worktree '.length);
    } else if (line.startsWith('HEAD ')) {
      head = line.slice('HEAD '.length);
    } else if (line.startsWith('branch ')) {
      const ref = line.slice('branch '.length);
      branch = ref.startsWith('refs/heads/')
        ? ref.slice('refs/heads/'.length)
        : ref;
    } else if (line === 'bare') {
      bare = true;
    } else if (line === 'detached') {
      detached = true;
    } else if (line === 'locked' || line.startsWith('locked ')) {
      locked = true;
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      prunable = true;
    }
  }

  flushStanza();
  return worktrees;
}

/**
 * Builds an isolated environment for passive Git probing: disables terminal
 * prompts and optional index locks, and strips inherited Git repo overrides.
 */
export function buildGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  return env;
}

function execGit(
  cwd: string,
  args: readonly string[],
  options: {
    timeoutMs: number;
    maxBufferBytes: number;
    signal?: AbortSignal;
  },
): Promise<ExecGitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'core.fsmonitor=false', ...args],
      {
        cwd,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBufferBytes,
        encoding: 'utf8',
        windowsHide: true,
        signal: options.signal,
        env: buildGitEnv(process.env),
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, stdout });
          return;
        }

        const errWithCode = error as NodeJS.ErrnoException & {
          code?: number | string;
        };
        const aborted =
          error.name === 'AbortError' || errWithCode.code === 'ABORT_ERR';
        resolve({
          ok: false,
          code: errWithCode.code,
          stderr: typeof stderr === 'string' ? stderr : '',
          message: error.message,
          aborted,
        });
      },
    );
  });
}

async function canonicalizePath(targetPath: string): Promise<string> {
  try {
    return await fs.promises.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isNotGitRepoFailure(failure: ExecGitFailure): boolean {
  return failure.code === 128 && /not a git repository/i.test(failure.stderr);
}

async function resolveGitBranch(
  cwd: string,
  execOptions: {
    timeoutMs: number;
    maxBufferBytes: number;
    signal?: AbortSignal;
  },
): Promise<{ ok: true; branch?: string } | { ok: false; error: string }> {
  const abbrev = await execGit(
    cwd,
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    execOptions,
  );
  if (abbrev.ok) {
    const trimmed = abbrev.stdout.trim();
    return trimmed.length > 0 ? { ok: true, branch: trimmed } : { ok: true };
  }

  if (abbrev.code === 128 && !abbrev.aborted) {
    const symbolic = await execGit(
      cwd,
      ['symbolic-ref', '--short', 'HEAD'],
      execOptions,
    );
    if (symbolic.ok) {
      const trimmed = symbolic.stdout.trim();
      return trimmed.length > 0 ? { ok: true, branch: trimmed } : { ok: true };
    }
    return { ok: false, error: symbolic.message };
  }

  return { ok: false, error: abbrev.message };
}

/**
 * Safely probes a directory using `execFile('git', ...)` without shell
 * interpolation, returning repository root, branch, worktree status, dirty
 * files, and worktree list.
 */
export async function probeGitDirectory(
  cwd: string,
  options: ProbeGitOptions = {},
): Promise<GitProbeResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_PROBE_TIMEOUT_MS;
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_GIT_MAX_BUFFER_BYTES;

  if (options.signal?.aborted) {
    return {
      kind: 'error',
      cwd,
      isGitRepo: false,
      isWorktree: false,
      dirtyFiles: [],
      worktrees: [],
      error: 'Git probe aborted',
    };
  }

  try {
    const stat = await fs.promises.stat(cwd);
    if (!stat.isDirectory()) {
      return {
        kind: 'invalid_cwd',
        cwd,
        isGitRepo: false,
        isWorktree: false,
        dirtyFiles: [],
        worktrees: [],
      };
    }
  } catch {
    return {
      kind: 'invalid_cwd',
      cwd,
      isGitRepo: false,
      isWorktree: false,
      dirtyFiles: [],
      worktrees: [],
    };
  }

  const execOptions = {
    timeoutMs,
    maxBufferBytes,
    signal: options.signal,
  };

  const toplevelRes = await execGit(
    cwd,
    ['rev-parse', '--show-toplevel'],
    execOptions,
  );
  if (!toplevelRes.ok) {
    if (isNotGitRepoFailure(toplevelRes)) {
      return {
        kind: 'not_git',
        cwd,
        isGitRepo: false,
        isWorktree: false,
        dirtyFiles: [],
        worktrees: [],
      };
    }
    return {
      kind: 'error',
      cwd,
      isGitRepo: false,
      isWorktree: false,
      dirtyFiles: [],
      worktrees: [],
      error: toplevelRes.message,
    };
  }

  const rawToplevel = toplevelRes.stdout.trim();
  if (rawToplevel.length === 0) {
    return {
      kind: 'error',
      cwd,
      isGitRepo: false,
      isWorktree: false,
      dirtyFiles: [],
      worktrees: [],
      error: 'git rev-parse --show-toplevel returned empty output',
    };
  }

  const [branchRes, statusRes, worktreeRes] = await Promise.all([
    resolveGitBranch(cwd, execOptions),
    execGit(cwd, ['status', '--porcelain', '-z', '-uall'], execOptions),
    execGit(cwd, ['worktree', 'list', '--porcelain'], execOptions),
  ]);

  if (!branchRes.ok) {
    return {
      kind: 'error',
      cwd,
      isGitRepo: false,
      isWorktree: false,
      dirtyFiles: [],
      worktrees: [],
      error: branchRes.error,
    };
  }
  if (!statusRes.ok) {
    return {
      kind: 'error',
      cwd,
      isGitRepo: false,
      isWorktree: false,
      dirtyFiles: [],
      worktrees: [],
      error: statusRes.message,
    };
  }
  if (!worktreeRes.ok) {
    return {
      kind: 'error',
      cwd,
      isGitRepo: false,
      isWorktree: false,
      dirtyFiles: [],
      worktrees: [],
      error: worktreeRes.message,
    };
  }

  const dirtyFiles = parseGitStatusPorcelain(statusRes.stdout);
  const parsedWorktrees = parseGitWorktreeList(worktreeRes.stdout);

  const [toplevel, worktrees] = await Promise.all([
    canonicalizePath(rawToplevel),
    Promise.all(
      parsedWorktrees.map(async (wt) => ({
        ...wt,
        path: await canonicalizePath(wt.path),
      })),
    ),
  ]);

  const mainWorktree = worktrees.find((wt) => wt.isMain) ?? worktrees[0];
  const repoRoot = mainWorktree?.path ?? toplevel;
  const isWorktree =
    mainWorktree !== undefined && mainWorktree.path !== toplevel;

  const result: GitProbeResult = {
    kind: 'git',
    cwd,
    isGitRepo: true,
    repoRoot,
    worktreeRoot: toplevel,
    isWorktree,
    dirtyFiles,
    worktrees,
  };
  if (branchRes.branch !== undefined) {
    result.branch = branchRes.branch;
  }
  return result;
}
