import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type DirectoryValidationError,
  validateDirectory,
} from './directory.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('validateDirectory', () => {
  it('resolves and trims an existing directory path', async () => {
    const dir = await makeTempDir('agy-deck-dir-');
    await expect(validateDirectory(`  ${dir}  `)).resolves.toBe(
      path.resolve(dir),
    );
  });

  it('rejects empty, whitespace-only, and NUL-byte paths', async () => {
    for (const invalid of ['', '   ', '/tmp/a\u0000b']) {
      await expect(
        validateDirectory(invalid, { label: 'Working directory' }),
      ).rejects.toMatchObject({
        name: 'DirectoryValidationError',
        kind: 'empty_or_invalid',
      } satisfies Partial<DirectoryValidationError>);
    }
  });

  it('enforces absolute paths when requireAbsolute is true', async () => {
    await expect(
      validateDirectory('relative/path', {
        label: 'targetCwd',
        requireAbsolute: true,
      }),
    ).rejects.toMatchObject({
      name: 'DirectoryValidationError',
      kind: 'not_absolute',
    } satisfies Partial<DirectoryValidationError>);
  });

  it('rejects non-existent paths', async () => {
    const missing = path.join(os.tmpdir(), 'agy-deck-missing-dir-12345');
    await expect(validateDirectory(missing)).rejects.toMatchObject({
      name: 'DirectoryValidationError',
      kind: 'not_found',
    } satisfies Partial<DirectoryValidationError>);
  });

  it('rejects regular files', async () => {
    const dir = await makeTempDir('agy-deck-file-');
    const filePath = path.join(dir, 'file.txt');
    await fs.writeFile(filePath, 'hello', 'utf8');
    await expect(validateDirectory(filePath)).rejects.toMatchObject({
      name: 'DirectoryValidationError',
      kind: 'not_directory',
    } satisfies Partial<DirectoryValidationError>);
  });
});
