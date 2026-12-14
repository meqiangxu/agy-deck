import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { execFileCommandRunner } from './command-runner.js';

describe('execFileCommandRunner', () => {
  it('executes commands without shell interpolation', async () => {
    const payload = '$(echo pwned); `echo pwned` && echo hi';
    const result = await execFileCommandRunner(
      process.execPath,
      ['-e', 'process.stdout.write(process.argv[1] ?? "")', payload],
      {
        cwd: os.tmpdir(),
        timeoutMs: 5_000,
        maxBufferBytes: 1024 * 1024,
      },
    );

    expect(result).toEqual({
      ok: true,
      stdout: payload,
      stderr: '',
    });
  });

  it('classifies missing executable as not_found', async () => {
    const result = await execFileCommandRunner(
      'agy-definitely-nonexistent-binary-12345',
      [],
      {
        cwd: os.tmpdir(),
        timeoutMs: 5_000,
        maxBufferBytes: 1024 * 1024,
      },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('not_found');
    }
  });

  it('classifies non-zero exit code as exit_error', async () => {
    const result = await execFileCommandRunner(
      process.execPath,
      ['-e', 'process.stderr.write("bad exit"); process.exit(2);'],
      {
        cwd: os.tmpdir(),
        timeoutMs: 5_000,
        maxBufferBytes: 1024 * 1024,
      },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('exit_error');
      expect(result.code).toBe(2);
      expect(result.stderr).toBe('bad exit');
    }
  });

  it('classifies exceeded maxBuffer as max_buffer', async () => {
    const result = await execFileCommandRunner(
      process.execPath,
      ['-e', 'process.stdout.write("x".repeat(4096))'],
      {
        cwd: os.tmpdir(),
        timeoutMs: 5_000,
        maxBufferBytes: 256,
      },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('max_buffer');
    }
  });

  it('classifies exceeded timeout as timeout', async () => {
    const result = await execFileCommandRunner(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 5000)'],
      {
        cwd: os.tmpdir(),
        timeoutMs: 50,
        maxBufferBytes: 1024 * 1024,
      },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('timeout');
    }
  });

  it('classifies pre-aborted and mid-flight signals as aborted', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const preResult = await execFileCommandRunner(
      process.execPath,
      ['-e', 'process.stdout.write("never")'],
      {
        cwd: os.tmpdir(),
        timeoutMs: 5_000,
        maxBufferBytes: 1024 * 1024,
        signal: preAborted.signal,
      },
    );
    expect(preResult.ok).toBe(false);
    if (!preResult.ok) {
      expect(preResult.kind).toBe('aborted');
    }

    const midFlight = new AbortController();
    const promise = execFileCommandRunner(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 5000)'],
      {
        cwd: os.tmpdir(),
        timeoutMs: 5_000,
        maxBufferBytes: 1024 * 1024,
        signal: midFlight.signal,
      },
    );
    setTimeout(() => {
      midFlight.abort();
    }, 30);
    const midResult = await promise;
    expect(midResult.ok).toBe(false);
    if (!midResult.ok) {
      expect(midResult.kind).toBe('aborted');
    }
  });
});
