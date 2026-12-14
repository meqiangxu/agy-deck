import { type SessionState } from '@agy-deck/shared';

/** Normalizes a file or directory path using POSIX rules without node:path. */
export function normalizePosixPath(input: string): string {
  const replaced = input.trim().replace(/\\/g, '/');
  if (replaced.length === 0) {
    return '.';
  }

  const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(replaced);
  const drivePrefix = driveMatch ? driveMatch[1] : '';
  const remainder = driveMatch ? (driveMatch[2] ?? '') : replaced;
  const isAbsolute = remainder.startsWith('/');

  const segments = remainder.split('/');
  const resolved: string[] = [];

  for (const segment of segments) {
    if (segment.length === 0 || segment === '.') {
      continue;
    }
    if (segment === '..') {
      const last = resolved[resolved.length - 1];
      if (last !== undefined && last !== '..') {
        resolved.pop();
      } else if (!isAbsolute && !drivePrefix) {
        resolved.push('..');
      }
      continue;
    }
    resolved.push(segment);
  }

  const joined = resolved.join('/');
  if (drivePrefix) {
    return isAbsolute ? `${drivePrefix}/${joined}` : `${drivePrefix}${joined}`;
  }
  if (isAbsolute) {
    return joined.length > 0 ? `/${joined}` : '/';
  }
  return joined.length > 0 ? joined : '.';
}

function isAbsolutePosixOrWindows(pathValue: string): boolean {
  return pathValue.startsWith('/') || /^[A-Za-z]:\//.test(pathValue);
}

/**
 * Canonicalizes a dirty file path for cross-session conflict detection,
 * matching daemon `normalizeDirtyFileKey` semantics.
 */
export function normalizeSessionDirtyFileKey(
  session: Pick<SessionState, 'cwd' | 'repoRoot'>,
  dirtyFile: string,
): string {
  const posixPath = dirtyFile.trim().replace(/\\/g, '/');
  if (isAbsolutePosixOrWindows(posixPath)) {
    return normalizePosixPath(posixPath);
  }
  const baseDir = normalizePosixPath(session.repoRoot ?? session.cwd);
  if (baseDir === '/') {
    return normalizePosixPath(`/${posixPath}`);
  }
  return normalizePosixPath(`${baseDir}/${posixPath}`);
}

/** Information about a dirty file modified by two or more active sessions. */
export interface OverlappingFileInfo {
  readonly normalizedKey: string;
  readonly displayPath: string;
  readonly sessionIds: readonly string[];
}

/** Sessions and dirty files attached to a single working directory. */
export interface WorktreeGroup {
  readonly cwd: string;
  readonly branch?: string;
  readonly isWorktree: boolean;
  readonly sessions: readonly SessionState[];
  readonly dirtyFiles: readonly string[];
  readonly overlappingKeys: readonly string[];
}

/**
 * Git repository group containing its worktree rows and repo-level conflicts.
 */
export interface RepoGroup {
  readonly repoRoot: string;
  readonly repoName: string;
  readonly worktrees: readonly WorktreeGroup[];
  readonly totalSessions: number;
  readonly totalDirtyFiles: number;
  readonly overlappingFiles: readonly OverlappingFileInfo[];
}

/** Non-Git directory group keyed by normalized `cwd`. */
export interface NonGitDirectoryGroup {
  readonly cwd: string;
  readonly dirName: string;
  readonly sessions: readonly SessionState[];
  readonly dirtyFiles: readonly string[];
  readonly overlappingFiles: readonly OverlappingFileInfo[];
}

/** Complete view model for the Repos & Worktrees view. */
export interface RepoWorktreeViewModel {
  readonly repos: readonly RepoGroup[];
  readonly nonGitGroups: readonly NonGitDirectoryGroup[];
  readonly overlappingFilesByKey: ReadonlyMap<string, OverlappingFileInfo>;
  readonly totalActiveSessions: number;
  readonly totalArchivedSessions: number;
  readonly totalConflicts: number;
}

/** Options controlling how sessions are grouped for Repos & Worktrees. */
export interface BuildRepoWorktreeOptions {
  readonly includeArchived?: boolean;
}

/** Extracts the final path segment (or root marker) from any path string. */
export function getBaseName(pathValue: string): string {
  const normalized = normalizePosixPath(pathValue);
  if (normalized === '/') {
    return '/';
  }
  const parts = normalized.split('/');
  const last = parts[parts.length - 1];
  return last !== undefined && last.length > 0 ? last : normalized;
}

function toDisplayRelativePath(
  normalizedKey: string,
  baseRoot: string,
): string {
  const prefix = baseRoot === '/' ? '/' : `${baseRoot}/`;
  if (normalizedKey.startsWith(prefix)) {
    return normalizedKey.slice(prefix.length);
  }
  return normalizedKey;
}

/**
 * Counts unique non-empty peer session IDs in `session.conflictWithSessionIds`,
 * excluding `session.id` itself.
 */
export function getUniqueConflictCount(
  session: Pick<SessionState, 'id' | 'conflictWithSessionIds'>,
): number {
  const selfId = session.id.trim();
  const uniquePeers = new Set<string>();
  for (const peerId of session.conflictWithSessionIds) {
    const trimmed = peerId.trim();
    if (trimmed.length > 0 && trimmed !== selfId) {
      uniquePeers.add(trimmed);
    }
  }
  return uniquePeers.size;
}

/**
 * Returns the set of normalized dirty-file keys shared between `session`
 * and at least one other non-archived session.
 */
export function getSessionConflictingFiles(
  session: Pick<
    SessionState,
    'id' | 'status' | 'cwd' | 'repoRoot' | 'dirtyFiles'
  >,
  allSessions: readonly SessionState[],
): Set<string> {
  if (session.status === 'archived') {
    return new Set<string>();
  }

  const sessionKeys = new Set<string>();
  for (const dirtyFile of session.dirtyFiles) {
    if (dirtyFile.trim().length === 0) {
      continue;
    }
    sessionKeys.add(normalizeSessionDirtyFileKey(session, dirtyFile));
  }

  const conflicts = new Set<string>();
  if (sessionKeys.size === 0) {
    return conflicts;
  }

  for (const peer of allSessions) {
    if (peer.id === session.id || peer.status === 'archived') {
      continue;
    }
    for (const dirtyFile of peer.dirtyFiles) {
      if (dirtyFile.trim().length === 0) {
        continue;
      }
      const key = normalizeSessionDirtyFileKey(peer, dirtyFile);
      if (sessionKeys.has(key)) {
        conflicts.add(key);
      }
    }
  }

  return conflicts;
}

/**
 * Selects the best session in a group to inspect for a dirty file (or any
 * dirty file when `targetFile` is omitted), preferring non-archived sessions.
 */
export function findSessionForDirtyFile(
  sessions: readonly SessionState[],
  targetFile?: string,
): SessionState | undefined {
  const ordered = [
    ...sessions.filter((s) => s.status !== 'archived'),
    ...sessions.filter((s) => s.status === 'archived'),
  ];

  if (targetFile !== undefined) {
    const normalizedTarget = targetFile.trim().replace(/\\/g, '/');
    const owner = ordered.find((s) =>
      s.dirtyFiles.some(
        (f) => f.trim().replace(/\\/g, '/') === normalizedTarget,
      ),
    );
    if (owner !== undefined) {
      return owner;
    }
  }

  return (
    ordered.find((s) => s.dirtyFiles.some((f) => f.trim().length > 0)) ??
    ordered[0]
  );
}

function collectDirtyFiles(sessions: readonly SessionState[]): string[] {
  const seen = new Set<string>();
  for (const session of sessions) {
    for (const file of session.dirtyFiles) {
      const trimmed = file.trim();
      if (trimmed.length > 0) {
        seen.add(trimmed.replace(/\\/g, '/'));
      }
    }
  }
  return [...seen].sort();
}

function collectGroupOverlaps(
  sessions: readonly SessionState[],
  overlappingFilesByKey: ReadonlyMap<string, OverlappingFileInfo>,
  baseRoot: string,
): OverlappingFileInfo[] {
  const activeSessionIds = new Set(
    sessions.filter((s) => s.status !== 'archived').map((s) => s.id),
  );
  const matched = new Map<string, OverlappingFileInfo>();

  for (const [key, info] of overlappingFilesByKey.entries()) {
    const involvesGroup = info.sessionIds.some((id) =>
      activeSessionIds.has(id),
    );
    if (!involvesGroup) {
      continue;
    }
    matched.set(key, {
      normalizedKey: key,
      displayPath: toDisplayRelativePath(key, baseRoot),
      sessionIds: info.sessionIds,
    });
  }

  return [...matched.values()].sort((a, b) =>
    a.displayPath.localeCompare(b.displayPath),
  );
}

/**
 * Groups sessions into Git repositories (with worktree sub-groups) and non-Git
 * directories, computing cross-session overlapping dirty-file conflicts.
 */
export function buildRepoWorktreeModel(
  sessions: readonly SessionState[],
  options: BuildRepoWorktreeOptions = {},
): RepoWorktreeViewModel {
  const includeArchived = options.includeArchived ?? false;
  let totalActiveSessions = 0;
  let totalArchivedSessions = 0;

  const activeHoldersByKey = new Map<string, Set<string>>();

  for (const session of sessions) {
    if (session.status === 'archived') {
      totalArchivedSessions += 1;
      continue;
    }
    totalActiveSessions += 1;

    for (const dirtyFile of session.dirtyFiles) {
      if (dirtyFile.trim().length === 0) {
        continue;
      }
      const key = normalizeSessionDirtyFileKey(session, dirtyFile);
      let holders = activeHoldersByKey.get(key);
      if (!holders) {
        holders = new Set<string>();
        activeHoldersByKey.set(key, holders);
      }
      holders.add(session.id);
    }
  }

  const overlappingFilesByKey = new Map<string, OverlappingFileInfo>();
  for (const [key, holders] of activeHoldersByKey.entries()) {
    if (holders.size >= 2) {
      overlappingFilesByKey.set(key, {
        normalizedKey: key,
        displayPath: key,
        sessionIds: [...holders].sort(),
      });
    }
  }

  const visibleSessions = includeArchived
    ? sessions
    : sessions.filter((s) => s.status !== 'archived');

  const repoBuckets = new Map<string, Map<string, SessionState[]>>();
  const nonGitBuckets = new Map<string, SessionState[]>();

  for (const session of visibleSessions) {
    const normalizedCwd = normalizePosixPath(session.cwd);
    const rawRoot = session.repoRoot?.trim();
    if (rawRoot !== undefined && rawRoot.length > 0) {
      const normalizedRoot = normalizePosixPath(rawRoot);
      let worktrees = repoBuckets.get(normalizedRoot);
      if (!worktrees) {
        worktrees = new Map<string, SessionState[]>();
        repoBuckets.set(normalizedRoot, worktrees);
      }
      let bucket = worktrees.get(normalizedCwd);
      if (!bucket) {
        bucket = [];
        worktrees.set(normalizedCwd, bucket);
      }
      bucket.push(session);
    } else {
      let bucket = nonGitBuckets.get(normalizedCwd);
      if (!bucket) {
        bucket = [];
        nonGitBuckets.set(normalizedCwd, bucket);
      }
      bucket.push(session);
    }
  }

  const repos: RepoGroup[] = [];
  for (const [repoRoot, worktreeMap] of repoBuckets.entries()) {
    const worktrees: WorktreeGroup[] = [];
    const allRepoSessions: SessionState[] = [];

    for (const [cwd, groupSessions] of worktreeMap.entries()) {
      const sortedSessions = [...groupSessions].sort((a, b) =>
        a.id.localeCompare(b.id),
      );
      allRepoSessions.push(...sortedSessions);

      const isWorktree = sortedSessions.some((s) => s.isWorktree);
      const branch = sortedSessions.find((s) => s.branch !== undefined)?.branch;
      const dirtyFiles = collectDirtyFiles(sortedSessions);
      const overlappingKeys = new Set<string>();

      for (const s of sortedSessions) {
        if (s.status === 'archived') {
          continue;
        }
        for (const file of s.dirtyFiles) {
          if (file.trim().length === 0) {
            continue;
          }
          const key = normalizeSessionDirtyFileKey(s, file);
          if (overlappingFilesByKey.has(key)) {
            overlappingKeys.add(key);
          }
        }
      }

      worktrees.push({
        cwd,
        branch,
        isWorktree,
        sessions: sortedSessions,
        dirtyFiles,
        overlappingKeys: [...overlappingKeys].sort(),
      });
    }

    worktrees.sort((a, b) => {
      if (a.isWorktree !== b.isWorktree) {
        return a.isWorktree ? 1 : -1;
      }
      return a.cwd.localeCompare(b.cwd);
    });

    const overlappingFiles = collectGroupOverlaps(
      allRepoSessions,
      overlappingFilesByKey,
      repoRoot,
    );

    const uniqueDirty = new Set<string>();
    for (const wt of worktrees) {
      for (const file of wt.dirtyFiles) {
        uniqueDirty.add(file);
      }
    }

    repos.push({
      repoRoot,
      repoName: getBaseName(repoRoot),
      worktrees,
      totalSessions: allRepoSessions.length,
      totalDirtyFiles: uniqueDirty.size,
      overlappingFiles,
    });
  }

  repos.sort((a, b) => {
    const aHasConflict = a.overlappingFiles.length > 0;
    const bHasConflict = b.overlappingFiles.length > 0;
    if (aHasConflict !== bHasConflict) {
      return aHasConflict ? -1 : 1;
    }
    return a.repoRoot.localeCompare(b.repoRoot);
  });

  const nonGitGroups: NonGitDirectoryGroup[] = [];
  for (const [cwd, groupSessions] of nonGitBuckets.entries()) {
    const sortedSessions = [...groupSessions].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    const dirtyFiles = collectDirtyFiles(sortedSessions);
    const overlappingFiles = collectGroupOverlaps(
      sortedSessions,
      overlappingFilesByKey,
      cwd,
    );
    nonGitGroups.push({
      cwd,
      dirName: getBaseName(cwd),
      sessions: sortedSessions,
      dirtyFiles,
      overlappingFiles,
    });
  }

  nonGitGroups.sort((a, b) => {
    const aHasConflict = a.overlappingFiles.length > 0;
    const bHasConflict = b.overlappingFiles.length > 0;
    if (aHasConflict !== bHasConflict) {
      return aHasConflict ? -1 : 1;
    }
    return a.cwd.localeCompare(b.cwd);
  });

  return {
    repos,
    nonGitGroups,
    overlappingFilesByKey,
    totalActiveSessions,
    totalArchivedSessions,
    totalConflicts: overlappingFilesByKey.size,
  };
}
