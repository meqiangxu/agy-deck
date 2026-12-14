import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findMatchingProject, loadProjectsCache } from './projects-cache.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-projects-cache-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('loadProjectsCache', () => {
  it('returns an empty map silently when projects.json is missing', () => {
    const dir = createTempDir();
    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    const result = loadProjectsCache(path.join(dir, 'missing.json'));

    expect(result.size).toBe(0);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('ignores malformed JSON or unexpected payload shapes', () => {
    const dir = createTempDir();
    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    const badJsonPath = path.join(dir, 'bad.json');
    fs.writeFileSync(badJsonPath, '{not-json', 'utf8');
    expect(loadProjectsCache(badJsonPath).size).toBe(0);

    const emptyPath = path.join(dir, 'empty.json');
    fs.writeFileSync(emptyPath, '   ', 'utf8');
    expect(loadProjectsCache(emptyPath).size).toBe(0);

    const scalarPath = path.join(dir, 'scalar.json');
    fs.writeFileSync(scalarPath, '42', 'utf8');
    expect(loadProjectsCache(scalarPath).size).toBe(0);

    expect(warnSpy).toHaveBeenCalled();
  });

  it('loads array and record shapes and normalizes paths', () => {
    const dir = createTempDir();
    const arrayCachePath = path.join(dir, 'array.json');
    fs.writeFileSync(
      arrayCachePath,
      JSON.stringify([
        {
          path: '/workspace/acme-api/.',
          name: 'Acme API',
          repoRoot: '/workspace/acme-api',
          branch: 'main',
        },
      ]),
      'utf8',
    );

    const arrayMap = loadProjectsCache(arrayCachePath);
    expect(arrayMap.get(path.resolve('/workspace/acme-api'))).toEqual({
      cwd: path.resolve('/workspace/acme-api'),
      title: 'Acme API',
      repoRoot: path.resolve('/workspace/acme-api'),
      branch: 'main',
    });

    const recordCachePath = path.join(dir, 'record.json');
    fs.writeFileSync(
      recordCachePath,
      JSON.stringify({
        projects: {
          '/workspace/acme-web': {
            title: 'Acme Web',
            repo_root: '/workspace/acme-web',
          },
        },
      }),
      'utf8',
    );

    const recordMap = loadProjectsCache(recordCachePath);
    expect(recordMap.get(path.resolve('/workspace/acme-web'))).toEqual({
      cwd: path.resolve('/workspace/acme-web'),
      title: 'Acme Web',
      repoRoot: path.resolve('/workspace/acme-web'),
    });
  });
});

describe('findMatchingProject', () => {
  it('prefers exact match and falls back to deepest ancestor', () => {
    const projects = new Map([
      [
        path.resolve('/workspace'),
        { cwd: path.resolve('/workspace'), title: 'Root' },
      ],
      [
        path.resolve('/workspace/acme'),
        { cwd: path.resolve('/workspace/acme'), title: 'Acme' },
      ],
      [
        path.resolve('/workspace/acme/packages/api'),
        { cwd: path.resolve('/workspace/acme/packages/api'), title: 'API' },
      ],
    ]);

    expect(
      findMatchingProject('/workspace/acme/packages/api', projects)?.title,
    ).toBe('API');
    expect(
      findMatchingProject('/workspace/acme/packages/web', projects)?.title,
    ).toBe('Acme');
    expect(findMatchingProject('/other/repo', projects)).toBeUndefined();
  });

  it('handles root path, sibling prefixes, trailing slashes, and empty map', () => {
    const rootPath = path.resolve('/');
    const projectsWithRoot = new Map([
      [rootPath, { cwd: rootPath, title: 'FS Root' }],
      [
        path.resolve('/workspace/acme'),
        { cwd: path.resolve('/workspace/acme'), title: 'Acme' },
      ],
    ]);

    expect(findMatchingProject(rootPath, projectsWithRoot)?.title).toBe(
      'FS Root',
    );
    expect(
      findMatchingProject('/unrelated/deep/dir', projectsWithRoot)?.title,
    ).toBe('FS Root');
    expect(
      findMatchingProject('/workspace/acme-2/src', projectsWithRoot)?.title,
    ).toBe('FS Root');
    expect(
      findMatchingProject('/workspace/acme/sub/../sub/', projectsWithRoot)
        ?.title,
    ).toBe('Acme');

    const projectsWithoutRoot = new Map([
      [
        path.resolve('/workspace/acme'),
        { cwd: path.resolve('/workspace/acme'), title: 'Acme' },
      ],
    ]);
    expect(
      findMatchingProject('/workspace/acme-2', projectsWithoutRoot),
    ).toBeUndefined();
    expect(findMatchingProject(rootPath, projectsWithoutRoot)).toBeUndefined();
    expect(findMatchingProject('/workspace/acme', new Map())).toBeUndefined();
  });
});
