import { type execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type GitWorktreeInfo,
  buildGitEnv,
  classifyGitWorktree,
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

function makeWorktree(
  overrides: Partial<GitWorktreeInfo> & { path: string },
): GitWorktreeInfo {
  return {
    bare: false,
    detached: false,
    isMain: false,
    ...overrides,
  };
}

describe('classifyGitWorktree', () => {
  it('returns isWorktree=false for normal single-stanza repos', () => {
    const worktrees = [makeWorktree({ path: '/repos/main', isMain: true })];

    expect(classifyGitWorktree('/repos/main', worktrees)).toEqual({
      repoRoot: '/repos/main',
      isWorktree: false,
    });
  });

  it('classifies main and linked worktrees for normal repos', () => {
    const worktrees = [
      makeWorktree({ path: '/repos/main', isMain: true }),
      makeWorktree({ path: '/repos/wt-feat' }),
    ];

    expect(classifyGitWorktree('/repos/main', worktrees)).toEqual({
      repoRoot: '/repos/main',
      isWorktree: false,
    });
    expect(classifyGitWorktree('/repos/wt-feat', worktrees)).toEqual({
      repoRoot: '/repos/main',
      isWorktree: true,
    });
  });

  it('does not misclassify submodules or nested submodules as worktrees', () => {
    const subWorktrees = [
      makeWorktree({ path: '/parent/.git/modules/libs/sub', isMain: true }),
    ];
    expect(classifyGitWorktree('/parent/libs/sub', subWorktrees)).toEqual({
      repoRoot: '/parent/libs/sub',
      isWorktree: false,
    });

    const nestedWorktrees = [
      makeWorktree({
        path: '/parent/.git/modules/libs/sub/modules/nested',
        isMain: true,
      }),
    ];
    expect(
      classifyGitWorktree('/parent/libs/sub/nested', nestedWorktrees),
    ).toEqual({
      repoRoot: '/parent/libs/sub/nested',
      isWorktree: false,
    });
  });

  it('handles submodules that have their own linked worktrees', () => {
    const worktrees = [
      makeWorktree({ path: '/parent/.git/modules/libs/sub', isMain: true }),
      makeWorktree({ path: '/tmp/sub-wt' }),
    ];

    expect(classifyGitWorktree('/parent/libs/sub', worktrees)).toEqual({
      repoRoot: '/parent/libs/sub',
      isWorktree: false,
    });
    expect(classifyGitWorktree('/tmp/sub-wt', worktrees)).toEqual({
      repoRoot: '/parent/.git/modules/libs/sub',
      isWorktree: true,
    });
  });

  it('classifies linked worktrees of bare repos and bare-only fallbacks', () => {
    const worktrees = [
      makeWorktree({ path: '/repos/bare.git', bare: true, isMain: true }),
      makeWorktree({ path: '/repos/bare-wt' }),
    ];

    expect(classifyGitWorktree('/repos/bare-wt', worktrees)).toEqual({
      repoRoot: '/repos/bare.git',
      isWorktree: true,
    });

    const bareOnly = [
      makeWorktree({ path: '/repos/bare.git', bare: true, isMain: true }),
    ];
    expect(classifyGitWorktree('/repos/bare-wt', bareOnly)).toEqual({
      repoRoot: '/repos/bare.git',
      isWorktree: true,
    });
  });

  it('does not misclassify --separate-git-dir repos as worktrees', () => {
    const worktrees = [
      makeWorktree({ path: '/external/gitdir', isMain: true }),
    ];

    expect(classifyGitWorktree('/repos/checkout', worktrees)).toEqual({
      repoRoot: '/repos/checkout',
      isWorktree: false,
    });
  });

  it('handles empty worktrees and ignores bare non-main stanzas', () => {
    expect(classifyGitWorktree('/repos/main', [])).toEqual({
      repoRoot: '/repos/main',
      isWorktree: false,
    });

    const bareNonMain = [
      makeWorktree({ path: '/external/gitdir', isMain: true }),
      makeWorktree({ path: '/repos/weird', bare: true }),
    ];
    expect(classifyGitWorktree('/repos/weird', bareNonMain)).toEqual({
      repoRoot: '/repos/weird',
      isWorktree: false,
    });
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

  it('classifies submodules, nested submodules, and submodule worktrees accurately', async () => {
    const baseDir = createTempDir('agy-submodule-');
    const leafSrcDir = path.join(baseDir, 'leaf-src');
    const subSrcDir = path.join(baseDir, 'sub-src');
    const parentDir = path.join(baseDir, 'parent');
    const subWtDir = path.join(baseDir, 'sub-wt');

    fs.mkdirSync(leafSrcDir);
    initRepoWithCommit(leafSrcDir);

    fs.mkdirSync(subSrcDir);
    initRepoWithCommit(subSrcDir);
    runGit(subSrcDir, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      leafSrcDir,
      'nested-leaf',
    ]);
    runGit(subSrcDir, ['commit', '-m', 'add nested submodule']);

    fs.mkdirSync(parentDir);
    initRepoWithCommit(parentDir);
    runGit(parentDir, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      subSrcDir,
      'libs/sub',
    ]);
    runGit(parentDir, ['commit', '-m', 'add sub submodule']);
    runGit(parentDir, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'update',
      '--init',
      '--recursive',
    ]);

    const subDir = path.join(parentDir, 'libs', 'sub');
    const nestedDir = path.join(subDir, 'nested-leaf');
    fs.writeFileSync(
      path.join(subDir, 'src', 'app.ts'),
      'export const a = 42;\n',
    );

    const canonicalSub = fs.realpathSync(subDir);
    const canonicalNested = fs.realpathSync(nestedDir);

    const subResult = await probeGitDirectory(subDir);
    expect(subResult.kind).toBe('git');
    expect(subResult.isGitRepo).toBe(true);
    expect(subResult.isWorktree).toBe(false);
    expect(subResult.repoRoot).toBe(canonicalSub);
    expect(subResult.worktreeRoot).toBe(canonicalSub);
    expect(subResult.repoRoot).not.toContain('.git/modules');
    expect(subResult.branch).toBe('main');
    expect(subResult.dirtyFiles).toEqual(['src/app.ts']);

    const subNestedCwdResult = await probeGitDirectory(
      path.join(subDir, 'src'),
    );
    expect(subNestedCwdResult.kind).toBe('git');
    expect(subNestedCwdResult.isWorktree).toBe(false);
    expect(subNestedCwdResult.repoRoot).toBe(canonicalSub);
    expect(subNestedCwdResult.worktreeRoot).toBe(canonicalSub);

    const nestedSubResult = await probeGitDirectory(nestedDir);
    expect(nestedSubResult.kind).toBe('git');
    expect(nestedSubResult.isGitRepo).toBe(true);
    expect(nestedSubResult.isWorktree).toBe(false);
    expect(nestedSubResult.repoRoot).toBe(canonicalNested);
    expect(nestedSubResult.worktreeRoot).toBe(canonicalNested);
    expect(nestedSubResult.repoRoot).not.toContain('.git/modules');

    runGit(subDir, ['worktree', 'add', '-b', 'feat/sub-wt', subWtDir]);
    const canonicalSubWt = fs.realpathSync(subWtDir);
    const canonicalSubGitDir = fs.realpathSync(
      path.join(parentDir, '.git', 'modules', 'libs', 'sub'),
    );

    const subWithWtResult = await probeGitDirectory(subDir);
    expect(subWithWtResult.isWorktree).toBe(false);
    expect(subWithWtResult.repoRoot).toBe(canonicalSub);
    expect(subWithWtResult.worktreeRoot).toBe(canonicalSub);

    const subWtResult = await probeGitDirectory(subWtDir);
    expect(subWtResult.kind).toBe('git');
    expect(subWtResult.isWorktree).toBe(true);
    expect(subWtResult.repoRoot).toBe(canonicalSubGitDir);
    expect(subWtResult.worktreeRoot).toBe(canonicalSubWt);
    expect(subWtResult.branch).toBe('feat/sub-wt');
  });

  it('classifies a linked worktree of a bare repository with bare repoRoot', async () => {
    const baseDir = createTempDir('agy-bare-wt-');
    const srcDir = path.join(baseDir, 'src-repo');
    const bareDir = path.join(baseDir, 'bare-repo.git');
    const wtDir = path.join(baseDir, 'bare-wt');

    fs.mkdirSync(srcDir);
    initRepoWithCommit(srcDir);
    runGit(baseDir, ['clone', '--bare', srcDir, bareDir]);
    runGit(bareDir, ['worktree', 'add', '-b', 'feat/bare-wt', wtDir]);

    const canonicalBare = fs.realpathSync(bareDir);
    const canonicalWt = fs.realpathSync(wtDir);

    const result = await probeGitDirectory(wtDir);
    expect(result.kind).toBe('git');
    expect(result.isGitRepo).toBe(true);
    expect(result.isWorktree).toBe(true);
    expect(result.repoRoot).toBe(canonicalBare);
    expect(result.worktreeRoot).toBe(canonicalWt);
    expect(result.branch).toBe('feat/bare-wt');
  });

  it('classifies submodule inside a linked worktree of a superproject', async () => {
    const baseDir = createTempDir('agy-super-wt-sub-');
    const subSrcDir = path.join(baseDir, 'sub-src');
    const parentDir = path.join(baseDir, 'parent');
    const parentWtDir = path.join(baseDir, 'parent-wt');

    fs.mkdirSync(subSrcDir);
    initRepoWithCommit(subSrcDir);

    fs.mkdirSync(parentDir);
    initRepoWithCommit(parentDir);
    runGit(parentDir, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      subSrcDir,
      'libs/sub',
    ]);
    runGit(parentDir, ['commit', '-m', 'add submodule']);

    runGit(parentDir, ['worktree', 'add', '-b', 'feat/parent-wt', parentWtDir]);
    runGit(parentWtDir, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'update',
      '--init',
    ]);

    const canonicalParent = fs.realpathSync(parentDir);
    const canonicalParentWt = fs.realpathSync(parentWtDir);
    const parentWtSubDir = path.join(parentWtDir, 'libs', 'sub');
    const canonicalParentWtSub = fs.realpathSync(parentWtSubDir);

    const parentWtResult = await probeGitDirectory(parentWtDir);
    expect(parentWtResult.kind).toBe('git');
    expect(parentWtResult.isWorktree).toBe(true);
    expect(parentWtResult.repoRoot).toBe(canonicalParent);
    expect(parentWtResult.worktreeRoot).toBe(canonicalParentWt);

    const subInWtResult = await probeGitDirectory(parentWtSubDir);
    expect(subInWtResult.kind).toBe('git');
    expect(subInWtResult.isWorktree).toBe(false);
    expect(subInWtResult.repoRoot).toBe(canonicalParentWtSub);
    expect(subInWtResult.worktreeRoot).toBe(canonicalParentWtSub);
    expect(subInWtResult.repoRoot).not.toContain('.git/worktrees');
  });
});
