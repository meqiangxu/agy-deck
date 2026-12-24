import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CommandRunner, type RunCommandResult } from './command-runner.js';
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
      worktreeRoot: fs.realpathSync(repoDir),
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

    expect(res.worktreeRoot).toBe(fs.realpathSync(repoDir));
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

  it('captures staged + unstaged edits (AM) and git add -N in unborn HEAD repos', async () => {
    const repoDir = createTempDir();
    runGit(repoDir, ['init']);
    fs.writeFileSync(
      path.join(repoDir, 'staged-then-edited.txt'),
      'staged line\n',
      'utf8',
    );
    runGit(repoDir, ['add', 'staged-then-edited.txt']);
    fs.writeFileSync(
      path.join(repoDir, 'staged-then-edited.txt'),
      'staged line\nunstaged line\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'intent.txt'),
      'intent content\n',
      'utf8',
    );
    runGit(repoDir, ['add', '-N', 'intent.txt']);

    const executor = new GitDiffExecutor();
    const res = await executor.getSessionDiff('session-unborn-am', repoDir);

    expect(res.diff).toContain(
      'diff --git a/staged-then-edited.txt b/staged-then-edited.txt',
    );
    expect(res.diff).toContain('+staged line');
    expect(res.diff).toContain('+unstaged line');
    expect(res.diff).toContain('diff --git a/intent.txt b/intent.txt');
    expect(res.diff).toContain('+intent content');
    expect(res.dirtyFiles).toEqual(['intent.txt', 'staged-then-edited.txt']);
    expect(res.untrackedFiles).toEqual([]);
  });

  it('handles completely empty unborn HEAD repo with only untracked files', async () => {
    const repoDir = createTempDir();
    runGit(repoDir, ['init']);
    fs.writeFileSync(path.join(repoDir, 'only-untracked.txt'), 'hi\n', 'utf8');

    const executor = new GitDiffExecutor();
    const res = await executor.getSessionDiff('session-empty-unborn', repoDir);

    expect(res.diff).toBe('');
    expect(res.dirtyFiles).toEqual(['only-untracked.txt']);
    expect(res.untrackedFiles).toEqual([
      { path: 'only-untracked.txt', content: 'hi\n' },
    ]);
  });

  it('handles SHA-256 unborn HEAD repositories', async () => {
    const repoDir = createTempDir();
    runGit(repoDir, ['init', '--object-format=sha256']);
    fs.writeFileSync(path.join(repoDir, 'sha256.txt'), 'hello 256\n', 'utf8');
    runGit(repoDir, ['add', 'sha256.txt']);

    const executor = new GitDiffExecutor();
    const res = await executor.getSessionDiff('session-sha256', repoDir);

    expect(res.diff).toContain('diff --git a/sha256.txt b/sha256.txt');
    expect(res.diff).toContain('+hello 256');
  });

  it('falls back to SHA-1 empty tree when rev-parse --show-object-format echoes flag', async () => {
    const repoDir = createTempDir();
    const seenArgs: Array<readonly string[]> = [];
    const runner: CommandRunner = (_cmd, args) => {
      seenArgs.push(args);
      if (args.includes('--show-toplevel')) {
        return Promise.resolve({
          ok: true,
          stdout: `${repoDir}\n`,
          stderr: '',
        });
      }
      if (args.includes('status')) {
        return Promise.resolve({ ok: true, stdout: '', stderr: '' });
      }
      if (args.includes('HEAD')) {
        return Promise.resolve({
          ok: false,
          kind: 'exit_error',
          code: 128,
          stdout: '',
          stderr: "fatal: ambiguous argument 'HEAD': unknown revision",
          message: 'exit 128',
        });
      }
      if (args.includes('--show-object-format')) {
        return Promise.resolve({
          ok: true,
          stdout: '--show-object-format\n',
          stderr: '',
        });
      }
      return Promise.resolve({
        ok: true,
        stdout: 'diff --git a/f.txt b/f.txt\n',
        stderr: '',
      });
    };

    const executor = new GitDiffExecutor({ commandRunner: runner });
    const res = await executor.getSessionDiff('session-old-git', repoDir);

    expect(res.diff).toBe('diff --git a/f.txt b/f.txt\n');
    expect(
      seenArgs.some((a) =>
        a.includes('4b825dc642cb6eb9a060e54bf8d69288fbee4904'),
      ),
    ).toBe(true);
  });

  it('maps failures during unborn HEAD fallback (rev-parse format & empty-tree diff)', async () => {
    const repoDir = createTempDir();

    const makeUnbornFailExecutor = (failAt: 'format' | 'empty-diff') => {
      const runner: CommandRunner = (_cmd, args) => {
        if (args.includes('--show-toplevel')) {
          return Promise.resolve({
            ok: true,
            stdout: `${repoDir}\n`,
            stderr: '',
          });
        }
        if (args.includes('status')) {
          return Promise.resolve({ ok: true, stdout: '', stderr: '' });
        }
        if (args.includes('HEAD')) {
          return Promise.resolve({
            ok: false,
            kind: 'exit_error',
            code: 128,
            stdout: '',
            stderr: "fatal: bad revision 'HEAD'",
            message: 'exit 128',
          });
        }
        if (args.includes('--show-object-format')) {
          if (failAt === 'format') {
            return Promise.resolve({
              ok: false,
              kind: 'exit_error',
              code: 1,
              stdout: '',
              stderr: 'format failed',
              message: 'exit 1',
            });
          }
          return Promise.resolve({ ok: true, stdout: 'sha1\n', stderr: '' });
        }
        return Promise.resolve({
          ok: false,
          kind: 'timeout',
          stdout: '',
          stderr: '',
          message: 'timed out',
        });
      };
      return new GitDiffExecutor({ commandRunner: runner });
    };

    await expect(
      makeUnbornFailExecutor('format').getSessionDiff('s1', repoDir),
    ).rejects.toMatchObject({ code: 'GIT_EXEC_ERROR' });
    await expect(
      makeUnbornFailExecutor('empty-diff').getSessionDiff('s2', repoDir),
    ).rejects.toMatchObject({ code: 'COMMAND_TIMEOUT' });
  });

  it('normalizes diff a/ and b/ prefixes despite diff.noprefix and diff.mnemonicPrefix', async () => {
    const committedRepo = initRepoWithCommit();
    runGit(committedRepo, ['config', 'diff.noprefix', 'true']);
    runGit(committedRepo, ['config', 'diff.mnemonicPrefix', 'true']);
    fs.writeFileSync(
      path.join(committedRepo, 'tracked.txt'),
      'line 1\nmodified\n',
      'utf8',
    );

    const executor = new GitDiffExecutor();
    const committedRes = await executor.getSessionDiff(
      'session-prefix-head',
      committedRepo,
    );
    expect(committedRes.diff).toContain(
      'diff --git a/tracked.txt b/tracked.txt',
    );
    expect(committedRes.diff).toContain('+++ b/tracked.txt');

    const unbornRepo = createTempDir();
    runGit(unbornRepo, ['init']);
    runGit(unbornRepo, ['config', 'diff.noprefix', 'true']);
    runGit(unbornRepo, ['config', 'diff.mnemonicPrefix', 'true']);
    fs.writeFileSync(path.join(unbornRepo, 'init.txt'), 'hello\n', 'utf8');
    runGit(unbornRepo, ['add', 'init.txt']);

    const unbornRes = await executor.getSessionDiff(
      'session-prefix-unborn',
      unbornRepo,
    );
    expect(unbornRes.diff).toContain('diff --git a/init.txt b/init.txt');
    expect(unbornRes.diff).toContain('+++ b/init.txt');
  });

  it('validates concurrency option and enforces bounded concurrent diff executions', async () => {
    for (const invalid of [0, -1, 1.5, Number.NaN]) {
      expect(() => new GitDiffExecutor({ concurrency: invalid })).toThrow(
        RangeError,
      );
    }

    const dirs = Array.from({ length: 5 }, () => createTempDir());
    let activeTopLevel = 0;
    let peakActive = 0;
    const gates: Array<() => void> = [];

    const runner: CommandRunner = (_cmd, args) => {
      if (args.includes('--show-toplevel')) {
        activeTopLevel += 1;
        peakActive = Math.max(peakActive, activeTopLevel);
        return new Promise<RunCommandResult>((resolve) => {
          gates.push(() => {
            activeTopLevel -= 1;
            resolve({ ok: true, stdout: `${dirs[0] ?? ''}\n`, stderr: '' });
          });
        });
      }
      return Promise.resolve({ ok: true, stdout: '', stderr: '' });
    };

    const executor = new GitDiffExecutor({
      commandRunner: runner,
      concurrency: 2,
    });
    const promises = dirs.map((dir, index) =>
      executor.getSessionDiff(`s-${String(index)}`, dir),
    );

    await vi.waitFor(() => {
      expect(gates).toHaveLength(2);
    });
    expect(peakActive).toBe(2);

    for (const _dir of dirs) {
      await vi.waitFor(() => {
        expect(gates.length).toBeGreaterThan(0);
      });
      gates.shift()?.();
    }
    const results = await Promise.all(promises);
    expect(results).toHaveLength(5);
    expect(peakActive).toBe(2);
  });

  it('aborts queued slot waiter without blocking subsequent requests', async () => {
    const dir1 = createTempDir();
    const dir2 = createTempDir();
    const dir3 = createTempDir();
    let releaseFirst!: () => void;

    const runner: CommandRunner = (_cmd, args, options) => {
      if (args.includes('--show-toplevel') && options.cwd === dir1) {
        return new Promise<RunCommandResult>((resolve) => {
          releaseFirst = () => {
            resolve({ ok: true, stdout: `${dir1}\n`, stderr: '' });
          };
        });
      }
      if (args.includes('--show-toplevel')) {
        return Promise.resolve({
          ok: true,
          stdout: `${options.cwd}\n`,
          stderr: '',
        });
      }
      return Promise.resolve({ ok: true, stdout: '', stderr: '' });
    };

    const executor = new GitDiffExecutor({
      commandRunner: runner,
      concurrency: 1,
    });
    const first = executor.getSessionDiff('s1', dir1);
    const abortController = new AbortController();
    const queuedAborted = executor.getSessionDiff('s2', dir2, {
      signal: abortController.signal,
    });
    const third = executor.getSessionDiff('s3', dir3);

    await vi.waitFor(() => {
      expect(releaseFirst).toBeDefined();
    });
    abortController.abort();
    await expect(queuedAborted).rejects.toMatchObject({
      code: 'REQUEST_ABORTED',
    });

    releaseFirst();
    await expect(first).resolves.toMatchObject({ sessionId: 's1' });
    await expect(third).resolves.toMatchObject({ sessionId: 's3' });
  });

  it('deduplicates concurrent identical (sessionId, cwd) calls, clones responses, and isolates aborts', async () => {
    const repoDir = createTempDir();
    let execCount = 0;
    let releaseDiff!: () => void;
    let capturedSignal: AbortSignal | undefined;

    const runner: CommandRunner = (_cmd, args, options) => {
      if (args.includes('--show-toplevel')) {
        execCount += 1;
        capturedSignal = options.signal;
        return new Promise<RunCommandResult>((resolve) => {
          releaseDiff = () => {
            if (options.signal?.aborted) {
              resolve({
                ok: false,
                kind: 'aborted',
                stdout: '',
                stderr: '',
                message: 'aborted',
              });
              return;
            }
            resolve({ ok: true, stdout: `${repoDir}\n`, stderr: '' });
          };
        });
      }
      if (args.includes('status')) {
        return Promise.resolve({
          ok: true,
          stdout: '',
          stderr: '',
        });
      }
      return Promise.resolve({
        ok: true,
        stdout: 'diff --git a/a.txt b/a.txt\n',
        stderr: '',
      });
    };

    const executor = new GitDiffExecutor({ commandRunner: runner });
    const c1 = new AbortController();
    const p1 = executor.getSessionDiff('same-session', repoDir, {
      signal: c1.signal,
    });
    const p2 = executor.getSessionDiff('same-session', path.join(repoDir, '.'));

    await vi.waitFor(() => {
      expect(releaseDiff).toBeDefined();
    });
    expect(execCount).toBe(1);

    // Partial abort: c1 rejects, runner signal stays active, p2 succeeds
    c1.abort();
    await expect(p1).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(capturedSignal?.aborted).toBe(false);

    releaseDiff();
    const r2 = await p2;
    expect(r2.diff).toBe('diff --git a/a.txt b/a.txt\n');

    // Sequential call runs fresh
    const p3 = executor.getSessionDiff('same-session', repoDir);
    await vi.waitFor(() => {
      expect(execCount).toBe(2);
    });
    releaseDiff();
    const r3 = await p3;
    r3.dirtyFiles.push('mutated');

    // Full abort: aborting all callers aborts runner signal and clears inFlight
    const c4a = new AbortController();
    const c4b = new AbortController();
    const p4a = executor.getSessionDiff('abort-all', repoDir, {
      signal: c4a.signal,
    });
    const p4b = executor.getSessionDiff('abort-all', repoDir, {
      signal: c4b.signal,
    });
    await vi.waitFor(() => {
      expect(execCount).toBe(3);
    });
    c4a.abort();
    c4b.abort();
    await expect(p4a).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    await expect(p4b).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(capturedSignal?.aborted).toBe(true);
    releaseDiff();

    // Concurrent cloning check
    const p5a = executor.getSessionDiff('clone-test', repoDir);
    const p5b = executor.getSessionDiff('clone-test', repoDir);
    await vi.waitFor(() => {
      expect(execCount).toBe(4);
    });
    releaseDiff();
    const [r5a, r5b] = await Promise.all([p5a, p5b]);
    r5a.dirtyFiles.push('extra.txt');
    expect(r5b.dirtyFiles).toEqual([]);
  });

  it('validates file cwd, pre-aborted signal, empty toplevel, and failure classifications across stages', async () => {
    const repoDir = createTempDir();
    const filePath = path.join(repoDir, 'not-a-dir.txt');
    fs.writeFileSync(filePath, 'hello', 'utf8');

    const preAborted = new AbortController();
    preAborted.abort();
    const neverRunner: CommandRunner = vi.fn();
    const executor = new GitDiffExecutor({ commandRunner: neverRunner });

    await expect(
      executor.getSessionDiff('s-pre', repoDir, { signal: preAborted.signal }),
    ).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(neverRunner).not.toHaveBeenCalled();

    await expect(
      executor.getSessionDiff('s-file', filePath),
    ).rejects.toMatchObject({ code: 'INVALID_CWD' });

    const emptyTopExecutor = new GitDiffExecutor({
      commandRunner: () =>
        Promise.resolve({ ok: true, stdout: '   \n', stderr: '' }),
    });
    await expect(
      emptyTopExecutor.getSessionDiff('s-empty-top', repoDir),
    ).rejects.toMatchObject({ code: 'NOT_A_GIT_REPO' });

    const notFoundExecutor = new GitDiffExecutor({
      commandRunner: () =>
        Promise.resolve({
          ok: false,
          kind: 'not_found',
          stdout: '',
          stderr: '',
          message: 'ENOENT',
        }),
    });
    await expect(
      notFoundExecutor.getSessionDiff('s-nf', repoDir),
    ).rejects.toMatchObject({
      code: 'GIT_EXEC_ERROR',
      message: 'git executable not found',
    });

    const spawnErrorOnStatus = new GitDiffExecutor({
      commandRunner: (_cmd, args) => {
        if (args.includes('--show-toplevel')) {
          return Promise.resolve({
            ok: true,
            stdout: `${repoDir}\n`,
            stderr: '',
          });
        }
        return Promise.resolve({
          ok: false,
          kind: 'spawn_error',
          stdout: '',
          stderr: '   ',
          message: 'spawn EACCES',
        });
      },
    });
    await expect(
      spawnErrorOnStatus.getSessionDiff('s-spawn', repoDir),
    ).rejects.toMatchObject({
      code: 'GIT_EXEC_ERROR',
      message: 'git status failed: spawn EACCES',
    });
  });

  it('slices 2-/3-/4-byte UTF-8 boundaries, handles invalid UTF-8 bytes, symlinks, and untracked caps', async () => {
    const repoDir = initRepoWithCommit();
    // 2-byte 'é' (c3 a9), 3-byte '中' (e4 b8 ad), 4-byte '😀' (f0 9f 98 80)
    fs.writeFileSync(path.join(repoDir, 'u2-cut.txt'), 'aaaaé', 'utf8'); // 5 bytes -> cut at 5? max=5: 4 'a' + 1st byte of é -> 'aaaa'
    fs.writeFileSync(path.join(repoDir, 'u2-fit.txt'), 'aaaé', 'utf8'); // 5 bytes -> fits exact with truncation trigger? add extra byte
    fs.writeFileSync(path.join(repoDir, 'u2-fit2.txt'), 'aaaéx', 'utf8'); // 6 bytes, max=5 -> 'aaaé'
    fs.writeFileSync(path.join(repoDir, 'u3-cut.txt'), 'aaa中', 'utf8'); // 6 bytes, max=5 -> 'aaa'
    fs.writeFileSync(path.join(repoDir, 'u4-cut.txt'), 'aaa😀', 'utf8'); // 7 bytes, max=5 -> 'aaa'
    fs.writeFileSync(
      path.join(repoDir, 'bad-lead.bin'),
      Buffer.from([0x61, 0x61, 0x61, 0x61, 0xf8, 0x62]),
    );
    fs.writeFileSync(
      path.join(repoDir, 'orphans.bin'),
      Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x62]),
    );

    const executor = new GitDiffExecutor({ maxUntrackedFileBytes: 5 });
    const utf8Res = await executor.getSessionDiff('s-utf8', repoDir);
    const byPath = new Map(utf8Res.untrackedFiles.map((f) => [f.path, f]));

    expect(byPath.get('u2-cut.txt')).toEqual({
      path: 'u2-cut.txt',
      content: 'aaaa',
      truncated: true,
    });
    expect(byPath.get('u2-fit2.txt')).toEqual({
      path: 'u2-fit2.txt',
      content: 'aaaé',
      truncated: true,
    });
    expect(byPath.get('u3-cut.txt')).toEqual({
      path: 'u3-cut.txt',
      content: 'aaa',
      truncated: true,
    });
    expect(byPath.get('u4-cut.txt')).toEqual({
      path: 'u4-cut.txt',
      content: 'aaa',
      truncated: true,
    });
    expect(byPath.get('bad-lead.bin')?.truncated).toBe(true);
    expect(byPath.get('orphans.bin')?.truncated).toBe(true);

    // Symlinks: intra-repo file (included), dir (skipped), dangling (skipped)
    const symRepo = initRepoWithCommit();
    const subDir = path.join(symRepo, 'sub');
    fs.mkdirSync(subDir);
    fs.writeFileSync(path.join(subDir, 'target.txt'), 'inside\n', 'utf8');
    fs.symlinkSync(
      path.join(subDir, 'target.txt'),
      path.join(symRepo, 'good-link.txt'),
    );
    fs.symlinkSync(subDir, path.join(symRepo, 'dir-link'));
    fs.symlinkSync(
      path.join(symRepo, 'missing.txt'),
      path.join(symRepo, 'dangling-link.txt'),
    );

    const symRes = await new GitDiffExecutor().getSessionDiff('s-sym', symRepo);
    expect(symRes.untrackedFiles).toEqual([
      { path: 'good-link.txt', content: 'inside\n' },
      { path: 'sub/target.txt', content: 'inside\n' },
    ]);

    // Total bytes budget & maxUntrackedFiles cap
    const capRepo = initRepoWithCommit();
    fs.writeFileSync(path.join(capRepo, 'a.txt'), '123456', 'utf8');
    fs.writeFileSync(path.join(capRepo, 'b.txt'), '123456', 'utf8');
    fs.writeFileSync(path.join(capRepo, 'c.txt'), '123456', 'utf8');

    const totalCapRes = await new GitDiffExecutor({
      maxUntrackedTotalBytes: 6,
    }).getSessionDiff('s-total-cap', capRepo);
    expect(totalCapRes.untrackedFiles).toEqual([
      { path: 'a.txt', content: '123456' },
      { path: 'b.txt', truncated: true },
      { path: 'c.txt', truncated: true },
    ]);

    const filesCapRes = await new GitDiffExecutor({
      maxUntrackedFiles: 2,
    }).getSessionDiff('s-files-cap', capRepo);
    expect(filesCapRes.dirtyFiles).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect(filesCapRes.untrackedFiles).toEqual([
      { path: 'a.txt', content: '123456' },
      { path: 'b.txt', content: '123456' },
    ]);
  });
});
