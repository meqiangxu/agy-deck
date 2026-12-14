import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type CommandRunner } from './command-runner.js';
import { GitDiffError, GitDiffExecutor } from './git-diff.js';

const tempDirs: string[] = [];

function createTempDir(prefix = 'agy-git-diff-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function initRepoWithCommit(): string {
  const repoDir = createTempDir();
  runGit(repoDir, ['init']);
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'line 1\n', 'utf8');
  runGit(repoDir, ['add', 'tracked.txt']);
  runGit(repoDir, ['commit', '-m', 'initial commit']);
  return repoDir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('GitDiffExecutor', () => {
  it('returns empty diff and file lists for a clean repo', async () => {
    const repoDir = initRepoWithCommit();
    const executor = new GitDiffExecutor();

    const res = await executor.getSessionDiff('session-1', repoDir);
    expect(res).toEqual({
      sessionId: 'session-1',
      diff: '',
      dirtyFiles: [],
      untrackedFiles: [],
    });
  });

  it('collects modified tracked diff and untracked text/binary/truncated files', async () => {
    const repoDir = initRepoWithCommit();
    fs.writeFileSync(
      path.join(repoDir, 'tracked.txt'),
      'line 1\nline 2\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repoDir, 'new.txt'), 'hello world\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'oversized.txt'),
      `${'a'.repeat(18)}😀`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'image.bin'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    );

    const executor = new GitDiffExecutor({ maxUntrackedFileBytes: 20 });
    const res = await executor.getSessionDiff('session-2', repoDir);

    expect(res.sessionId).toBe('session-2');
    expect(res.diff).toContain('diff --git a/tracked.txt b/tracked.txt');
    expect(res.diff).toContain('+line 2');
    expect(res.dirtyFiles).toEqual([
      'image.bin',
      'new.txt',
      'oversized.txt',
      'tracked.txt',
    ]);
    expect(res.untrackedFiles).toEqual([
      { path: 'image.bin', binary: true },
      { path: 'new.txt', content: 'hello world\n' },
      {
        path: 'oversized.txt',
        content: 'a'.repeat(18),
        truncated: true,
      },
    ]);
  });

  it('resolves untracked files from worktreeRoot when cwd is a subdirectory', async () => {
    const repoDir = initRepoWithCommit();
    const subDir = path.join(repoDir, 'packages', 'app');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'root-note.md'), '# root\n', 'utf8');
    fs.writeFileSync(path.join(subDir, 'sub-note.md'), '# sub\n', 'utf8');

    const executor = new GitDiffExecutor();
    const res = await executor.getSessionDiff('session-sub', subDir);

    expect(res.dirtyFiles).toEqual([
      'packages/app/sub-note.md',
      'root-note.md',
    ]);
    expect(res.untrackedFiles).toEqual([
      { path: 'packages/app/sub-note.md', content: '# sub\n' },
      { path: 'root-note.md', content: '# root\n' },
    ]);
  });

  it('handles unborn HEAD repos with staged and untracked files', async () => {
    const repoDir = createTempDir();
    runGit(repoDir, ['init']);
    fs.writeFileSync(path.join(repoDir, 'staged.txt'), 'staged\n', 'utf8');
    runGit(repoDir, ['add', 'staged.txt']);
    fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'new\n', 'utf8');

    const executor = new GitDiffExecutor();
    const res = await executor.getSessionDiff('session-unborn', repoDir);

    expect(res.diff).toContain('diff --git a/staged.txt b/staged.txt');
    expect(res.diff).toContain('+staged');
    expect(res.dirtyFiles).toEqual(['staged.txt', 'untracked.txt']);
    expect(res.untrackedFiles).toEqual([
      { path: 'untracked.txt', content: 'new\n' },
    ]);
  });

  it('skips symlinks escaping worktreeRoot', async () => {
    const repoDir = initRepoWithCommit();
    const outsideDir = createTempDir('agy-outside-');
    const secretFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(secretFile, 'top-secret', 'utf8');
    fs.symlinkSync(secretFile, path.join(repoDir, 'escape-link.txt'));

    const executor = new GitDiffExecutor();
    const res = await executor.getSessionDiff('session-symlink', repoDir);

    expect(res.dirtyFiles).toContain('escape-link.txt');
    expect(res.untrackedFiles).toEqual([]);
  });

  it('includes legitimate untracked filenames starting with ..', async () => {
    const repoDir = initRepoWithCommit();
    fs.writeFileSync(
      path.join(repoDir, '..notes.txt'),
      'valid double-dot file\n',
      'utf8',
    );

    const executor = new GitDiffExecutor();
    const res = await executor.getSessionDiff('session-dotdot', repoDir);

    expect(res.untrackedFiles).toEqual([
      { path: '..notes.txt', content: 'valid double-dot file\n' },
    ]);
  });

  it('throws INVALID_CWD for non-existent cwd and NOT_A_GIT_REPO for plain dir', async () => {
    const executor = new GitDiffExecutor();
    const missing = path.join(os.tmpdir(), `agy-missing-${String(Date.now())}`);

    await expect(
      executor.getSessionDiff('s-missing', missing),
    ).rejects.toMatchObject({
      code: 'INVALID_CWD',
    });

    const plainDir = createTempDir('agy-plain-');
    await expect(
      executor.getSessionDiff('s-plain', plainDir),
    ).rejects.toMatchObject({
      code: 'NOT_A_GIT_REPO',
    });
  });

  it('maps runner timeout, max_buffer, aborted, and exit_error failures', async () => {
    const repoDir = createTempDir();

    const makeExecutor = (
      kind: 'timeout' | 'max_buffer' | 'aborted' | 'exit_error',
    ): GitDiffExecutor => {
      const runner: CommandRunner = () =>
        Promise.resolve({
          ok: false,
          kind,
          code: kind === 'exit_error' ? 1 : undefined,
          stdout: '',
          stderr: kind === 'exit_error' ? 'fatal: broken repo' : '',
          message: `mock ${kind}`,
        });
      return new GitDiffExecutor({ commandRunner: runner });
    };

    await expect(
      makeExecutor('timeout').getSessionDiff('s', repoDir),
    ).rejects.toMatchObject({ code: 'COMMAND_TIMEOUT' });
    await expect(
      makeExecutor('max_buffer').getSessionDiff('s', repoDir),
    ).rejects.toMatchObject({ code: 'DIFF_TOO_LARGE' });
    await expect(
      makeExecutor('aborted').getSessionDiff('s', repoDir),
    ).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    await expect(
      makeExecutor('exit_error').getSessionDiff('s', repoDir),
    ).rejects.toBeInstanceOf(GitDiffError);
    await expect(
      makeExecutor('exit_error').getSessionDiff('s', repoDir),
    ).rejects.toMatchObject({ code: 'GIT_EXEC_ERROR' });
  });
});
