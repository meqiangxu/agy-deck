import { type SessionState } from '@agy-deck/shared';
import { describe, expect, it } from 'vitest';
import {
  buildRepoWorktreeModel,
  getBaseName,
  getSessionConflictingFiles,
  getUniqueConflictCount,
  normalizePosixPath,
  normalizeSessionDirtyFileKey,
} from './repo-grouping.js';

function makeSession(
  overrides: Partial<SessionState> & { readonly id: string },
): SessionState {
  return {
    title: overrides.id,
    cwd: '/workspace/repo',
    isWorktree: false,
    status: 'running',
    currentAction: 'Working',
    contextUsagePct: 25,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('normalizePosixPath', () => {
  it('normalizes backslashes, dot segments, and trailing slashes', () => {
    expect(normalizePosixPath('/Users/dev/repo/')).toBe('/Users/dev/repo');
    expect(normalizePosixPath('C:\\work\\repo\\src\\..\\lib\\')).toBe(
      'C:/work/repo/lib',
    );
    expect(normalizePosixPath('/')).toBe('/');
    expect(normalizePosixPath('src/./auth/../auth/session.ts')).toBe(
      'src/auth/session.ts',
    );
  });
});

describe('normalizeSessionDirtyFileKey', () => {
  it('resolves repo-relative and absolute dirty file paths', () => {
    const key = normalizeSessionDirtyFileKey(
      {
        cwd: '/work/repo-wt-1/',
        repoRoot: '/work/repo/',
      },
      'src\\auth\\session.ts',
    );
    expect(key).toBe('/work/repo/src/auth/session.ts');

    const nonGitKey = normalizeSessionDirtyFileKey(
      { cwd: '/tmp/scratch/' },
      'notes.md',
    );
    expect(nonGitKey).toBe('/tmp/scratch/notes.md');
  });
});

describe('buildRepoWorktreeModel', () => {
  it('groups Git sessions by repoRoot, separates non-Git, and flags overlaps', () => {
    const authSession = makeSession({
      id: 'mock-session-auth',
      title: 'Auth refactor',
      cwd: '/repos/agy-deck',
      repoRoot: '/repos/agy-deck/',
      branch: 'feat/auth',
      isWorktree: false,
      dirtyFiles: ['src/auth/session.ts', 'src/auth/tokens.ts', '  '],
    });
    const billingSession = makeSession({
      id: 'mock-session-billing',
      title: 'Billing checkout',
      cwd: '/repos/agy-deck-wt-billing',
      repoRoot: '/repos/agy-deck',
      branch: 'feat/billing',
      isWorktree: true,
      dirtyFiles: ['src\\auth\\session.ts', 'src/billing/invoice.ts'],
    });
    const secondOnMain = makeSession({
      id: 'mock-session-docs',
      title: 'Docs update',
      cwd: '/repos/agy-deck/',
      repoRoot: '/repos/agy-deck',
      branch: 'feat/auth',
      isWorktree: false,
      dirtyFiles: ['README.md'],
    });
    const nonGitA = makeSession({
      id: 'scratch-1',
      title: 'Scratch A',
      cwd: '/tmp/notes',
      dirtyFiles: ['todo.md'],
    });
    const nonGitB = makeSession({
      id: 'scratch-2',
      title: 'Scratch B',
      cwd: '/tmp/notes/',
      dirtyFiles: ['todo.md', 'draft.txt'],
    });
    const archivedSession = makeSession({
      id: 'archived-1',
      title: 'Old work',
      cwd: '/repos/agy-deck',
      repoRoot: '/repos/agy-deck',
      status: 'archived',
      dirtyFiles: ['README.md'],
    });

    const model = buildRepoWorktreeModel([
      billingSession,
      authSession,
      secondOnMain,
      nonGitA,
      nonGitB,
      archivedSession,
    ]);

    expect(model.totalActiveSessions).toBe(5);
    expect(model.totalArchivedSessions).toBe(1);
    expect(model.totalConflicts).toBe(2);

    expect(model.repos).toHaveLength(1);
    const repo = model.repos[0];
    expect(repo?.repoRoot).toBe('/repos/agy-deck');
    expect(repo?.totalSessions).toBe(3);
    expect(repo?.worktrees).toHaveLength(2);

    // Main checkout comes before worktree.
    expect(repo?.worktrees[0]?.isWorktree).toBe(false);
    expect(repo?.worktrees[0]?.sessions.map((s) => s.id)).toEqual([
      'mock-session-auth',
      'mock-session-docs',
    ]);
    expect(repo?.worktrees[1]?.isWorktree).toBe(true);
    expect(repo?.worktrees[1]?.branch).toBe('feat/billing');

    expect(repo?.overlappingFiles).toEqual([
      {
        normalizedKey: '/repos/agy-deck/src/auth/session.ts',
        displayPath: 'src/auth/session.ts',
        sessionIds: ['mock-session-auth', 'mock-session-billing'],
      },
    ]);

    expect(model.nonGitGroups).toHaveLength(1);
    expect(model.nonGitGroups[0]?.overlappingFiles).toEqual([
      {
        normalizedKey: '/tmp/notes/todo.md',
        displayPath: 'todo.md',
        sessionIds: ['scratch-1', 'scratch-2'],
      },
    ]);

    // Archived session does not trigger false conflict on README.md.
    const docsConflicts = getSessionConflictingFiles(secondOnMain, [
      authSession,
      billingSession,
      secondOnMain,
      archivedSession,
    ]);
    expect(docsConflicts.size).toBe(0);
  });

  it('reveals archived sessions when includeArchived is true without false conflicts', () => {
    const active = makeSession({
      id: 's1',
      cwd: '/repos/app',
      repoRoot: '/repos/app',
      dirtyFiles: ['index.ts'],
    });
    const archived = makeSession({
      id: 's2',
      cwd: '/repos/app',
      repoRoot: '/repos/app',
      status: 'archived',
      dirtyFiles: ['index.ts'],
    });

    const model = buildRepoWorktreeModel([active, archived], {
      includeArchived: true,
    });
    expect(model.repos[0]?.totalSessions).toBe(2);
    expect(model.repos[0]?.overlappingFiles).toHaveLength(0);
  });

  it('places whitespace-only repoRoot into nonGitGroups', () => {
    const blankRoot = makeSession({
      id: 'blank-root',
      cwd: '/tmp/scratch',
      repoRoot: '   ',
    });
    const model = buildRepoWorktreeModel([blankRoot]);
    expect(model.repos).toHaveLength(0);
    expect(model.nonGitGroups).toHaveLength(1);
    expect(model.nonGitGroups[0]?.cwd).toBe('/tmp/scratch');
  });
});

describe('getBaseName', () => {
  it('extracts basenames for POSIX, Windows, root, and relative paths', () => {
    expect(getBaseName('/workspace/app')).toBe('app');
    expect(getBaseName('/workspace/app/')).toBe('app');
    expect(getBaseName('C:\\repo\\app\\')).toBe('app');
    expect(getBaseName('/')).toBe('/');
    expect(getBaseName('///')).toBe('/');
    expect(getBaseName('C:/')).toBe('C:/');
    expect(getBaseName('C:\\')).toBe('C:/');
    expect(getBaseName('relative/dir/file.ts')).toBe('file.ts');
    expect(getBaseName('.')).toBe('.');
  });
});

describe('getUniqueConflictCount', () => {
  it('excludes self ID, empty/whitespace entries, and duplicate peer IDs', () => {
    expect(
      getUniqueConflictCount({
        id: 's-1',
        conflictWithSessionIds: [
          's-1',
          ' s-1 ',
          '',
          '   ',
          's-2',
          's-2',
          's-3',
        ],
      }),
    ).toBe(2);
    expect(
      getUniqueConflictCount({
        id: 's-1',
        conflictWithSessionIds: [],
      }),
    ).toBe(0);
  });
});
