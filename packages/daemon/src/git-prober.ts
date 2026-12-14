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

/** Parsed branch and dirty-file metadata from porcelain v2 status output. */
export interface ParsedGitStatus {
  branch?: string;
  dirtyFiles: string[];
}

/**
 * Extended porcelain v2 status metadata including untracked file paths
 * separated from tracked dirty files.
 */
export interface ParsedGitStatusDetailed extends ParsedGitStatus {
  untrackedPaths: string[];
}

/** Options controlling a single Git directory probe. */
export interface ProbeGitOptions {
  timeoutMs?: number;
  maxBufferBytes?: number;
  signal?: AbortSignal;
}

interface ExecGitOptions {
  timeoutMs: number;
  maxBufferBytes: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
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

function sliceAfterSpaces(
  entry: string,
  spaceCount: number,
): string | undefined {
  let seen = 0;
  for (let index = 0; index < entry.length; index += 1) {
    if (entry[index] === ' ') {
      seen += 1;
      if (seen === spaceCount) {
        return entry.slice(index + 1);
      }
    }
  }
  return undefined;
}

const BRANCH_HEAD_PREFIX = '# branch.head ';

/**
 * Parses `git status --porcelain=v2 [--branch] -z -uall` output into branch
 * metadata, sorted/deduplicated dirty file paths, and sorted/deduplicated
 * untracked file paths.
 */
export function parseGitStatusPorcelainV2Detailed(
  stdout: string,
): ParsedGitStatusDetailed {
  const tokens = stdout.split('\0');
  const files = new Set<string>();
  const untracked = new Set<string>();
  let branch: string | undefined;

  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];
    if (entry === undefined || entry.length === 0) {
      continue;
    }

    if (entry.startsWith(BRANCH_HEAD_PREFIX)) {
      const head = entry.slice(BRANCH_HEAD_PREFIX.length);
      if (head === '(detached)') {
        branch = 'HEAD';
      } else if (head.length > 0) {
        branch = head;
      }
      continue;
    }

    if (entry.startsWith('# ') || entry.startsWith('! ')) {
      continue;
    }

    if (entry.startsWith('? ')) {
      const filePath = normalizePorcelainPath(entry.slice(2));
      if (filePath !== undefined) {
        files.add(filePath);
        untracked.add(filePath);
      }
      continue;
    }

    if (entry.startsWith('1 ')) {
      const rawPath = sliceAfterSpaces(entry, 8);
      const filePath =
        rawPath !== undefined ? normalizePorcelainPath(rawPath) : undefined;
      if (filePath !== undefined) {
        files.add(filePath);
      }
      continue;
    }

    if (entry.startsWith('2 ')) {
      const rawPath = sliceAfterSpaces(entry, 9);
      const filePath =
        rawPath !== undefined ? normalizePorcelainPath(rawPath) : undefined;
      if (filePath !== undefined) {
        files.add(filePath);
      }
      index += 1;
      const origRaw = tokens[index];
      if (origRaw !== undefined) {
        const origPath = normalizePorcelainPath(origRaw);
        if (origPath !== undefined) {
          files.add(origPath);
        }
      }
      continue;
    }

    if (entry.startsWith('u ')) {
      const rawPath = sliceAfterSpaces(entry, 10);
      const filePath =
        rawPath !== undefined ? normalizePorcelainPath(rawPath) : undefined;
      if (filePath !== undefined) {
        files.add(filePath);
      }
    }
  }

  const parsed: ParsedGitStatusDetailed = {
    dirtyFiles: [...files].sort(),
    untrackedPaths: [...untracked].sort(),
  };
  if (branch !== undefined) {
    parsed.branch = branch;
  }
  return parsed;
}

/**
 * Parses `git status --porcelain=v2 --branch -z -uall` output into branch
 * metadata and sorted, deduplicated repo-relative POSIX dirty file paths.
 */
export function parseGitStatusPorcelainV2(stdout: string): ParsedGitStatus {
  const detailed = parseGitStatusPorcelainV2Detailed(stdout);
  const parsed: ParsedGitStatus = {
    dirtyFiles: detailed.dirtyFiles,
  };
  if (detailed.branch !== undefined) {
    parsed.branch = detailed.branch;
  }
  return parsed;
}

/** Classification of a probed Git working tree against its worktree list. */
export interface WorktreeClassification {
  repoRoot: string;
  isWorktree: boolean;
}

/**
 * Determines the canonical repository root and whether `toplevel` is a linked
 * worktree, avoiding false positives when Git reports an external gitdir (such
 * as submodules or `--separate-git-dir` repositories) as the main stanza.
 */
export function classifyGitWorktree(
  toplevel: string,
  worktrees: readonly GitWorktreeInfo[],
): WorktreeClassification {
  const mainWorktree = worktrees.find((wt) => wt.isMain) ?? worktrees[0];
  if (mainWorktree === undefined || mainWorktree.path === toplevel) {
    return { repoRoot: toplevel, isWorktree: false };
  }

  const matchesLinkedWorktree = worktrees.some(
    (wt) => wt !== mainWorktree && !wt.bare && wt.path === toplevel,
  );
  if (matchesLinkedWorktree || mainWorktree.bare) {
    return { repoRoot: mainWorktree.path, isWorktree: true };
  }

  return { repoRoot: toplevel, isWorktree: false };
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
  options: ExecGitOptions,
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
        env: options.env ?? buildGitEnv(process.env),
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

  const execOptions: ExecGitOptions = {
    timeoutMs,
    maxBufferBytes,
    signal: options.signal,
    env: buildGitEnv(process.env),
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

  const [statusRes, worktreeRes] = await Promise.all([
    execGit(
      cwd,
      ['status', '--porcelain=v2', '--branch', '-z', '-uall'],
      execOptions,
    ),
    execGit(cwd, ['worktree', 'list', '--porcelain'], execOptions),
  ]);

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

  const parsedStatus = parseGitStatusPorcelainV2(statusRes.stdout);
  const dirtyFiles = parsedStatus.dirtyFiles;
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

  const { repoRoot, isWorktree } = classifyGitWorktree(toplevel, worktrees);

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
  if (parsedStatus.branch !== undefined) {
    result.branch = parsedStatus.branch;
  }
  return result;
}
