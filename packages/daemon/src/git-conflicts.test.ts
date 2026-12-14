import { describe, expect, it } from 'vitest';
import { type SessionState } from '@agy-deck/shared';
import {
  computeSessionConflicts,
  normalizeDirtyFileKey,
  stringArraysEqual,
} from './git-conflicts.js';

function makeSession(
  overrides: Partial<SessionState> & Pick<SessionState, 'id' | 'cwd'>,
): SessionState {
  return {
    title: overrides.id,
    isWorktree: false,
    status: 'running',
    currentAction: '',
    contextUsagePct: 0,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 1_000,
    ...overrides,
  };
}

describe('normalizeDirtyFileKey', () => {
  it('normalizes relative, dot-prefixed, backslash, and absolute paths', () => {
    const session = {
      cwd: '/workspace/repo-wt',
      repoRoot: '/workspace/repo',
    };
    const expected = '/workspace/repo/src/index.ts';

    expect(normalizeDirtyFileKey(session, 'src/index.ts')).toBe(expected);
    expect(normalizeDirtyFileKey(session, './src/index.ts')).toBe(expected);
    expect(normalizeDirtyFileKey(session, 'src\\index.ts')).toBe(expected);
    expect(normalizeDirtyFileKey(session, '/workspace/repo/src/index.ts')).toBe(
      expected,
    );
  });

  it('falls back to cwd when repoRoot is undefined', () => {
    expect(normalizeDirtyFileKey({ cwd: '/workspace/plain' }, 'notes.md')).toBe(
      '/workspace/plain/notes.md',
    );
  });
});

describe('computeSessionConflicts', () => {
  it('computes symmetric conflicts for sessions sharing repoRoot and file', () => {
    const conflicts = computeSessionConflicts([
      makeSession({
        id: 's1',
        cwd: '/workspace/repo',
        repoRoot: '/workspace/repo',
        dirtyFiles: ['src/a.ts', 'src/b.ts'],
      }),
      makeSession({
        id: 's2',
        cwd: '/workspace/repo-wt',
        repoRoot: '/workspace/repo',
        isWorktree: true,
        dirtyFiles: ['./src/b.ts', 'src/c.ts'],
      }),
    ]);

    expect(conflicts.get('s1')).toEqual(['s2']);
    expect(conflicts.get('s2')).toEqual(['s1']);
  });

  it('handles multi-session conflict chains and triangles accurately', () => {
    const conflicts = computeSessionConflicts([
      makeSession({
        id: 'a',
        cwd: '/workspace/repo',
        repoRoot: '/workspace/repo',
        dirtyFiles: ['shared-ab.ts'],
      }),
      makeSession({
        id: 'b',
        cwd: '/workspace/repo-wt1',
        repoRoot: '/workspace/repo',
        dirtyFiles: ['shared-ab.ts', 'shared-bc.ts'],
      }),
      makeSession({
        id: 'c',
        cwd: '/workspace/repo-wt2',
        repoRoot: '/workspace/repo',
        dirtyFiles: ['shared-bc.ts'],
      }),
    ]);

    expect(conflicts.get('a')).toEqual(['b']);
    expect(conflicts.get('b')).toEqual(['a', 'c']);
    expect(conflicts.get('c')).toEqual(['b']);
  });

  it('does not conflict on identical relative paths in different repoRoots', () => {
    const conflicts = computeSessionConflicts([
      makeSession({
        id: 's1',
        cwd: '/workspace/repo-one',
        repoRoot: '/workspace/repo-one',
        dirtyFiles: ['src/index.ts'],
      }),
      makeSession({
        id: 's2',
        cwd: '/workspace/repo-two',
        repoRoot: '/workspace/repo-two',
        dirtyFiles: ['src/index.ts'],
      }),
    ]);

    expect(conflicts.get('s1')).toEqual([]);
    expect(conflicts.get('s2')).toEqual([]);
  });

  it('excludes archived sessions from conflict detection', () => {
    const conflicts = computeSessionConflicts([
      makeSession({
        id: 'active',
        cwd: '/workspace/repo',
        repoRoot: '/workspace/repo',
        dirtyFiles: ['src/app.ts'],
      }),
      makeSession({
        id: 'archived',
        cwd: '/workspace/repo-wt',
        repoRoot: '/workspace/repo',
        status: 'archived',
        dirtyFiles: ['src/app.ts'],
      }),
    ]);

    expect(conflicts.get('active')).toEqual([]);
    expect(conflicts.get('archived')).toEqual([]);
  });
});

describe('stringArraysEqual', () => {
  it('compares arrays by length and element order', () => {
    expect(stringArraysEqual(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(stringArraysEqual(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(stringArraysEqual(['a'], ['a', 'b'])).toBe(false);
  });
});
