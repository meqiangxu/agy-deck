import { type spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGY_DECK_SESSION_ID_ENV } from '@agy-deck/shared';
import {
  SessionLaunchError,
  createSessionLauncher,
  deriveSessionTitle,
  validateSessionCwd,
} from './session-launcher.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-launcher-test-'));
  tempDirs.push(dir);
  return dir;
}

class MockChildProcess extends EventEmitter {
  pid = 4242;
  unref = vi.fn();
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('validateSessionCwd', () => {
  it('resolves a valid existing directory', async () => {
    const dir = createTempDir();
    const resolved = await validateSessionCwd(`  ${dir}  `);
    expect(resolved).toBe(path.resolve(dir));
  });

  it('rejects empty, NUL-byte, missing, and non-directory paths', async () => {
    const dir = createTempDir();
    const filePath = path.join(dir, 'file.txt');
    fs.writeFileSync(filePath, 'hello', 'utf8');

    await expect(validateSessionCwd('   ')).rejects.toMatchObject({
      code: 'INVALID_CWD',
      statusCode: 400,
    });
    await expect(validateSessionCwd(`${dir}\0bad`)).rejects.toMatchObject({
      code: 'INVALID_CWD',
      statusCode: 400,
    });
    await expect(
      validateSessionCwd(path.join(dir, 'does-not-exist')),
    ).rejects.toMatchObject({
      code: 'INVALID_CWD',
      statusCode: 400,
    });
    await expect(validateSessionCwd(filePath)).rejects.toMatchObject({
      code: 'INVALID_CWD',
      statusCode: 400,
    });
  });
});

describe('deriveSessionTitle', () => {
  it('prefers explicit title when non-empty', () => {
    expect(deriveSessionTitle('ignored prompt', '  Custom Title  ')).toBe(
      'Custom Title',
    );
  });

  it('collapses whitespace and truncates long prompts to 80 chars', () => {
    expect(deriveSessionTitle('  Fix   all\n  failing   tests  ', '   ')).toBe(
      'Fix all failing tests',
    );

    const longPrompt = 'a'.repeat(100);
    const derived = deriveSessionTitle(longPrompt);
    expect(derived).toHaveLength(80);
    expect(derived.endsWith('…')).toBe(true);
  });
});

describe('createSessionLauncher', () => {
  it('spawns agy with shell: false, detached: true, stdio: ignore, and unrefs child', async () => {
    const dir = createTempDir();
    const child = new MockChildProcess();
    const spawnMock = vi.fn(() => {
      queueMicrotask(() => {
        child.emit('spawn');
      });
      return child;
    });

    const launcher = createSessionLauncher({
      agyBin: '/usr/local/bin/agy',
      spawnFn: spawnMock as unknown as typeof spawn,
      generateId: () => 'sess-generated-1',
    });

    const result = await launcher({
      cwd: dir,
      prompt: 'Add tests for launcher',
    });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const firstCall = spawnMock.mock.calls[0] as unknown as [
      string,
      string[],
      {
        cwd: string;
        env: Record<string, string | undefined>;
        shell: boolean;
        stdio: string;
        detached: boolean;
      },
    ];
    expect(firstCall[0]).toBe('/usr/local/bin/agy');
    expect(firstCall[1]).toEqual(['-p', 'Add tests for launcher']);
    expect(firstCall[2].cwd).toBe(path.resolve(dir));
    expect(firstCall[2].env[AGY_DECK_SESSION_ID_ENV]).toBe('sess-generated-1');
    expect(firstCall[2].shell).toBe(false);
    expect(firstCall[2].stdio).toBe('ignore');
    expect(firstCall[2].detached).toBe(true);
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      sessionId: 'sess-generated-1',
      cwd: path.resolve(dir),
      title: 'Add tests for launcher',
      pid: 4242,
    });

    // Post-spawn error events should be safely swallowed.
    expect(() => {
      child.emit('error', new Error('late child error'));
    }).not.toThrow();
  });

  it('propagates params.sessionId and resolves AGY_DECK_AGY_BIN > AGY_BIN > agy', async () => {
    const dir = createTempDir();
    const spawnMock = vi.fn(() => {
      const child = new MockChildProcess();
      queueMicrotask(() => {
        child.emit('spawn');
      });
      return child;
    });

    const launcher = createSessionLauncher({
      env: { AGY_DECK_AGY_BIN: '/deck/agy', AGY_BIN: '/legacy/agy' },
      spawnFn: spawnMock as unknown as typeof spawn,
      generateId: () => 'fallback-id',
    });

    const result = await launcher({
      cwd: dir,
      prompt: 'Custom session ID test',
      sessionId: 'handoff-child-99',
    });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const customCall = spawnMock.mock.calls[0] as unknown as [
      string,
      string[],
      { env: Record<string, string | undefined> },
    ];
    expect(customCall[0]).toBe('/deck/agy');
    expect(customCall[1]).toEqual(['-p', 'Custom session ID test']);
    expect(customCall[2].env[AGY_DECK_SESSION_ID_ENV]).toBe('handoff-child-99');
    expect(result.sessionId).toBe('handoff-child-99');

    const fallbackLauncher = createSessionLauncher({
      env: { AGY_BIN: '/legacy/agy' },
      spawnFn: spawnMock as unknown as typeof spawn,
      generateId: () => 'fallback-id-2',
    });
    await fallbackLauncher({ cwd: dir, prompt: 'Fallback bin test' });
    const fallbackCall = spawnMock.mock.calls[1] as unknown as [
      string,
      string[],
    ];
    expect(fallbackCall[0]).toBe('/legacy/agy');
    expect(fallbackCall[1]).toEqual(['-p', 'Fallback bin test']);
  });

  it('maps ENOENT spawn errors to 503 LAUNCH_FAILED and generic errors to 502', async () => {
    const dir = createTempDir();

    const enoentSpawn = vi.fn(() => {
      const child = new MockChildProcess();
      queueMicrotask(() => {
        const err = Object.assign(new Error('spawn agy ENOENT'), {
          code: 'ENOENT',
        });
        child.emit('error', err);
      });
      return child;
    });

    const enoentLauncher = createSessionLauncher({
      spawnFn: enoentSpawn as unknown as typeof spawn,
    });
    await expect(
      enoentLauncher({ cwd: dir, prompt: 'test' }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SessionLaunchError &&
        err.code === 'LAUNCH_FAILED' &&
        err.statusCode === 503,
    );

    const genericSpawn = vi.fn(() => {
      const child = new MockChildProcess();
      queueMicrotask(() => {
        const err = Object.assign(new Error('permission denied'), {
          code: 'EACCES',
        });
        child.emit('error', err);
      });
      return child;
    });

    const genericLauncher = createSessionLauncher({
      spawnFn: genericSpawn as unknown as typeof spawn,
    });
    await expect(
      genericLauncher({ cwd: dir, prompt: 'test' }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SessionLaunchError &&
        err.code === 'LAUNCH_FAILED' &&
        err.statusCode === 502,
    );
  });
});
