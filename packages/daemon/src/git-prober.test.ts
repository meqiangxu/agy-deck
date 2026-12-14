import { type execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildGitEnv,
  parseGitStatusPorcelain,
  parseGitStatusPorcelainV2,
  parseGitWorktreeList,
  probeGitDirectory,
} from './git-prober.js';

const { execFileSpy } = vi.hoisted(() => ({
  execFileSpy: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<{
    execFile: typeof execFile;
    execFileSync: typeof execFileSync;
  }>();
  const wrappedExecFile = ((...args: unknown[]) => {
    execFileSpy(...args);
    return (actual.execFile as (...inner: unknown[]) => unknown)(...args);
  }) as typeof actual.execFile;
  return {
    ...actual,
    execFile: wrappedExecFile,
  };
});

const tempDirs: string[] = [];

function createTempDir(prefix = 'agy-git-prober-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function initRepoWithCommit(dir: string): void {
  runGit(dir, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const a = 1;\n');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', 'init']);
}

afterEach(() => {
  execFileSpy.mockClear();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('buildGitEnv', () => {
  it('sets GIT_OPTIONAL_LOCKS=0 and GIT_TERMINAL_PROMPT=0 and strips repo overrides', () => {
    const env = buildGitEnv({
      PATH: '/usr/bin',
      GIT_DIR: '/some/other/.git',
      GIT_WORK_TREE: '/some/other',
      GIT_INDEX_FILE: '/some/other/.git/index',
      GIT_COMMON_DIR: '/some/other/.git',
    });

    expect(env.GIT_OPTIONAL_LOCKS).toBe('0');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_WORK_TREE).toBeUndefined();
    expect(env.GIT_INDEX_FILE).toBeUndefined();
    expect(env.GIT_COMMON_DIR).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
  });
});

describe('parseGitStatusPorcelain', () => {
  it('parses leading spaces, staged+unstaged, spaces, renames, and skips !!', () => {
    const raw = [
      ' M src/unstaged.ts',
      'MM src/both.ts',
      '?? dir with spaces/new file.ts',
      'R  src/new-name.ts',
      'src/old-name.ts',
      'C  src/copy.ts',
      'src/original.ts',
      '!! ignored.log',
      '',
    ].join('\0');

    expect(parseGitStatusPorcelain(raw)).toEqual([
      'dir with spaces/new file.ts',
      'src/both.ts',
      'src/copy.ts',
      'src/new-name.ts',
      'src/old-name.ts',
      'src/original.ts',
      'src/unstaged.ts',
    ]);
  });

  it('returns empty array for empty stdout', () => {
    expect(parseGitStatusPorcelain('')).toEqual([]);
  });
});

describe('parseGitStatusPorcelainV2', () => {
  it('parses branch, detached HEAD, unborn branch, and all entry types', () => {
    const raw = [
      '# branch.oid 0123456789abcdef',
      '# branch.head feat/porcelain-v2',
      '# branch.upstream origin/feat/porcelain-v2',
      '# branch.ab +1 -2',
      '# stash 3',
      '1 .M N... 100644 100644 100644 a b src/unstaged.ts',
      '1 MM N... 100644 100644 100644 a b dir with spaces/ leading.ts',
      '2 R. N... 100644 100644 100644 a b R100 src/new-name.ts',
      'src/old-name.ts',
      '2 C. N... 100644 100644 100644 a b C100 src/copy.ts',
      'src/original.ts',
      'u UU N... 100644 100644 100644 100644 a b c src/conflict.ts',
      '? dir with spaces/new file.ts',
      '! ignored.log',
      '',
    ].join('\0');

    expect(parseGitStatusPorcelainV2(raw)).toEqual({
      branch: 'feat/porcelain-v2',
      dirtyFiles: [
        'dir with spaces/ leading.ts',
        'dir with spaces/new file.ts',
        'src/conflict.ts',
        'src/copy.ts',
        'src/new-name.ts',
        'src/old-name.ts',
        'src/original.ts',
        'src/unstaged.ts',
      ],
    });
  });

  it('maps detached HEAD to HEAD and parses unborn branch header', () => {
    const detached = ['# branch.oid abc', '# branch.head (detached)', ''].join(
      '\0',
    );
    expect(parseGitStatusPorcelainV2(detached)).toEqual({
      branch: 'HEAD',
      dirtyFiles: [],
    });

    const unborn = ['# branch.oid (initial)', '# branch.head trunk', ''].join(
      '\0',
    );
    expect(parseGitStatusPorcelainV2(unborn)).toEqual({
      branch: 'trunk',
      dirtyFiles: [],
    });
  });

  it('returns empty dirtyFiles and undefined branch for empty stdout', () => {
    expect(parseGitStatusPorcelainV2('')).toEqual({ dirtyFiles: [] });
  });
});

describe('parseGitWorktreeList', () => {
  it('parses main, linked, bare, detached, locked, and prunable stanzas', () => {
    const raw = [
      'worktree /repos/main',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /repos/wt-feature',
      'HEAD 2222222222222222222222222222222222222222',
      'branch refs/heads/feat/test',
      'locked reason here',
      '',
      'worktree /repos/wt-detached',
      'HEAD 3333333333333333333333333333333333333333',
      'detached',
      'prunable gitdir file points to non-existent location',
      '',
      'worktree /repos/bare.git',
      'bare',
      '',
    ].join('\n');

    expect(parseGitWorktreeList(raw)).toEqual([
      {
        path: '/repos/main',
        head: '1111111111111111111111111111111111111111',
        branch: 'main',
        bare: false,
        detached: false,
        isMain: true,
      },
      {
        path: '/repos/wt-feature',
        head: '2222222222222222222222222222222222222222',
        branch: 'feat/test',
        bare: false,
        detached: false,
        isMain: false,
        locked: true,
      },
      {
        path: '/repos/wt-detached',
        head: '3333333333333333333333333333333333333333',
        bare: false,
        detached: true,
        isMain: false,
        prunable: true,
      },
      {
        path: '/repos/bare.git',
        bare: true,
        detached: false,
        isMain: false,
      },
    ]);
  });
});

describe('probeGitDirectory', () => {
  it('probes main repo, subdirectory, and linked git worktree', async () => {
    const baseDir = createTempDir();
    const mainDir = path.join(baseDir, 'main-repo');
    const wtDir = path.join(baseDir, 'wt-feature');
    fs.mkdirSync(mainDir);
    initRepoWithCommit(mainDir);

    runGit(mainDir, ['worktree', 'add', '-b', 'feat/wt', wtDir]);

    fs.writeFileSync(
      path.join(mainDir, 'src', 'app.ts'),
      'export const a = 2;\n',
    );
    fs.mkdirSync(path.join(mainDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(mainDir, 'nested', 'new file.ts'), 'x\n');

    fs.writeFileSync(
      path.join(wtDir, 'src', 'app.ts'),
      'export const a = 3;\n',
    );

    const canonicalMain = fs.realpathSync(mainDir);
    const canonicalWt = fs.realpathSync(wtDir);

    const mainResult = await probeGitDirectory(mainDir);
    expect(mainResult.kind).toBe('git');
    expect(mainResult.isGitRepo).toBe(true);
    expect(mainResult.isWorktree).toBe(false);
    expect(mainResult.repoRoot).toBe(canonicalMain);
    expect(mainResult.worktreeRoot).toBe(canonicalMain);
    expect(mainResult.branch).toBe('main');
    expect(mainResult.dirtyFiles).toEqual(['nested/new file.ts', 'src/app.ts']);
    expect(mainResult.worktrees).toHaveLength(2);
    expect(mainResult.worktrees[0]?.isMain).toBe(true);

    const subResult = await probeGitDirectory(path.join(mainDir, 'src'));
    expect(subResult.kind).toBe('git');
    expect(subResult.isWorktree).toBe(false);
    expect(subResult.repoRoot).toBe(canonicalMain);
    expect(subResult.dirtyFiles).toEqual(['nested/new file.ts', 'src/app.ts']);

    const wtResult = await probeGitDirectory(wtDir);
    expect(wtResult.kind).toBe('git');
    expect(wtResult.isGitRepo).toBe(true);
    expect(wtResult.isWorktree).toBe(true);
    expect(wtResult.repoRoot).toBe(canonicalMain);
    expect(wtResult.worktreeRoot).toBe(canonicalWt);
    expect(wtResult.branch).toBe('feat/wt');
    expect(wtResult.dirtyFiles).toEqual(['src/app.ts']);
  });

  it('handles unborn HEAD and detached HEAD', async () => {
    const unbornDir = createTempDir('agy-unborn-');
    runGit(unbornDir, ['init', '-b', 'trunk']);
    fs.writeFileSync(path.join(unbornDir, 'draft.txt'), 'draft\n');

    const unbornResult = await probeGitDirectory(unbornDir);
    expect(unbornResult.kind).toBe('git');
    expect(unbornResult.branch).toBe('trunk');
    expect(unbornResult.dirtyFiles).toEqual(['draft.txt']);

    const detachedDir = createTempDir('agy-detached-');
    initRepoWithCommit(detachedDir);
    runGit(detachedDir, ['checkout', '--detach']);

    const detachedResult = await probeGitDirectory(detachedDir);
    expect(detachedResult.kind).toBe('git');
    expect(detachedResult.branch).toBe('HEAD');
  });

  it('returns not_git for non-Git directories and invalid_cwd for missing dirs', async () => {
    const nonGitDir = createTempDir('agy-non-git-');
    const nonGitResult = await probeGitDirectory(nonGitDir);
    expect(nonGitResult).toEqual({
      kind: 'not_git',
      cwd: nonGitDir,
      isGitRepo: false,
      isWorktree: false,
      dirtyFiles: [],
      worktrees: [],
    });

    const missingDir = path.join(nonGitDir, 'does-not-exist');
    const missingResult = await probeGitDirectory(missingDir);
    expect(missingResult.kind).toBe('invalid_cwd');
    expect(missingResult.isGitRepo).toBe(false);
  });

  it('returns error without throwing when aborted', async () => {
    const repoDir = createTempDir('agy-abort-');
    initRepoWithCommit(repoDir);
    const controller = new AbortController();
    controller.abort();

    const result = await probeGitDirectory(repoDir, {
      signal: controller.signal,
    });
    expect(result.kind).toBe('error');
    expect(result.isGitRepo).toBe(false);
  });

  it('ignores inherited GIT_DIR and GIT_WORK_TREE env overrides', async () => {
    const repoDir = createTempDir('agy-env-isolated-');
    const decoyDir = createTempDir('agy-env-decoy-');
    initRepoWithCommit(repoDir);
    initRepoWithCommit(decoyDir);

    vi.stubEnv('GIT_DIR', path.join(decoyDir, '.git'));
    vi.stubEnv('GIT_WORK_TREE', decoyDir);

    const result = await probeGitDirectory(repoDir);
    expect(result.kind).toBe('git');
    expect(result.repoRoot).toBe(fs.realpathSync(repoDir));
  });

  it('spawns 3 git processes with shared env for normal and unborn repos', async () => {
    const normalDir = createTempDir('agy-spawn-normal-');
    initRepoWithCommit(normalDir);
    execFileSpy.mockClear();

    const normalRes = await probeGitDirectory(normalDir);
    expect(normalRes.kind).toBe('git');
    expect(normalRes.branch).toBe('main');
    expect(execFileSpy).toHaveBeenCalledTimes(3);

    const normalCalls = execFileSpy.mock.calls;
    const normalArgs = normalCalls.map((call) => call[1] as string[]);
    expect(normalArgs).toEqual([
      ['-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'],
      [
        '-c',
        'core.fsmonitor=false',
        'status',
        '--porcelain=v2',
        '--branch',
        '-z',
        '-uall',
      ],
      ['-c', 'core.fsmonitor=false', 'worktree', 'list', '--porcelain'],
    ]);
    const normalEnvs = normalCalls.map(
      (call) => (call[2] as { env?: NodeJS.ProcessEnv }).env,
    );
    expect(normalEnvs[0]).toBeDefined();
    expect(normalEnvs[1]).toBe(normalEnvs[0]);
    expect(normalEnvs[2]).toBe(normalEnvs[0]);

    const unbornDir = createTempDir('agy-spawn-unborn-');
    runGit(unbornDir, ['init', '-b', 'trunk']);
    execFileSpy.mockClear();

    const unbornRes = await probeGitDirectory(unbornDir);
    expect(unbornRes.kind).toBe('git');
    expect(unbornRes.branch).toBe('trunk');
    expect(execFileSpy).toHaveBeenCalledTimes(3);
  });

  it('spawns only 1 git process for a non-git directory', async () => {
    const nonGitDir = createTempDir('agy-spawn-nongit-');
    execFileSpy.mockClear();

    const result = await probeGitDirectory(nonGitDir);
    expect(result.kind).toBe('not_git');
    expect(execFileSpy).toHaveBeenCalledTimes(1);
  });

  it('detects real git renames and merge conflicts in dirtyFiles', async () => {
    const repoDir = createTempDir('agy-git-conflict-');
    initRepoWithCommit(repoDir);

    runGit(repoDir, ['checkout', '-b', 'branch-a']);
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'from-a\n', 'utf8');
    runGit(repoDir, ['commit', '-am', 'commit-a']);

    runGit(repoDir, ['checkout', 'main']);
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'from-main\n', 'utf8');
    runGit(repoDir, ['commit', '-am', 'commit-main']);

    try {
      runGit(repoDir, ['merge', 'branch-a']);
    } catch {
      // Expected merge conflict on README.md.
    }

    fs.mkdirSync(path.join(repoDir, 'moved'), { recursive: true });
    runGit(repoDir, ['mv', 'src/app.ts', 'moved/app.ts']);

    const result = await probeGitDirectory(repoDir);
    expect(result.kind).toBe('git');
    expect(result.dirtyFiles).toEqual([
      'README.md',
      'moved/app.ts',
      'src/app.ts',
    ]);
  });
});
