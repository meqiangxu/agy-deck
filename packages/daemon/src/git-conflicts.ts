import path from 'node:path';
import { type SessionState } from '@agy-deck/shared';

/**
 * Normalizes a dirty file path to a canonical absolute path key for
 * cross-session conflict matching.
 */
export function normalizeDirtyFileKey(
  session: Pick<SessionState, 'cwd' | 'repoRoot'>,
  dirtyFile: string,
): string {
  const posixPath = dirtyFile.replace(/\\/g, '/');
  if (path.posix.isAbsolute(posixPath) || path.isAbsolute(posixPath)) {
    return path.resolve(posixPath);
  }
  const baseDir = path.resolve(session.repoRoot ?? session.cwd);
  return path.resolve(baseDir, posixPath);
}

/**
 * Computes symmetric, irreflexive, sorted conflict session ID lists across
 * all non-archived sessions based on overlapping dirty files.
 */
export function computeSessionConflicts(
  sessions: Iterable<SessionState>,
): Map<string, string[]> {
  const sessionList = [...sessions];
  const fileHolders = new Map<string, Set<string>>();
  const conflicts = new Map<string, string[]>();

  for (const session of sessionList) {
    if (session.status === 'archived') {
      conflicts.set(session.id, []);
      continue;
    }

    for (const dirtyFile of session.dirtyFiles) {
      if (dirtyFile.trim().length === 0) {
        continue;
      }
      const key = normalizeDirtyFileKey(session, dirtyFile);
      let holders = fileHolders.get(key);
      if (!holders) {
        holders = new Set<string>();
        fileHolders.set(key, holders);
      }
      holders.add(session.id);
    }
  }

  for (const session of sessionList) {
    if (session.status === 'archived') {
      continue;
    }

    const peerIds = new Set<string>();
    for (const dirtyFile of session.dirtyFiles) {
      if (dirtyFile.trim().length === 0) {
        continue;
      }
      const key = normalizeDirtyFileKey(session, dirtyFile);
      const holders = fileHolders.get(key);
      if (!holders) {
        continue;
      }
      for (const peerId of holders) {
        if (peerId !== session.id) {
          peerIds.add(peerId);
        }
      }
    }

    conflicts.set(session.id, [...peerIds].sort());
  }

  return conflicts;
}

/** Checks exact ordered equality between two string arrays. */
export function stringArraysEqual(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) {
      return false;
    }
  }
  return true;
}
