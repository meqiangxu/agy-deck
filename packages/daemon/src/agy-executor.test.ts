import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type SessionState } from '@agy-deck/shared';
import {
  AgyExecutor,
  DEFAULT_HANDOFF_SUMMARY_PROMPT,
  parseAgyJsonOutput,
} from './agy-executor.js';
import { type CommandRunner } from './command-runner.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-exec-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeSession(
  cwd: string,
  overrides: Partial<SessionState> = {},
): SessionState {
  return {
    id: 'parent-session-1',
    title: 'Fix auth bug',
    cwd,
    isWorktree: false,
    status: 'running',
    currentAction: 'Editing auth.ts',
    contextUsagePct: 45,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 1_000,
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('parseAgyJsonOutput', () => {
  it('parses JSON objects, nested fields, NDJSON, and plain text', () => {
    expect(
      parseAgyJsonOutput(
        JSON.stringify({
          summary: 'Done with auth',
          session_id: 'child-123',
        }),
      ),
    ).toEqual({
      text: 'Done with auth',
      sessionId: 'child-123',
    });

    expect(
      parseAgyJsonOutput(
        JSON.stringify({
          result: {
            response: 'Nested text',
            conversationId: 'conv-456',
          },
        }),
      ),
    ).toEqual({
      text: 'Nested text',
      sessionId: 'conv-456',
    });

    const ndjson = [
      JSON.stringify({ type: 'progress', text: 'working' }),
      JSON.stringify({ type: 'done', output: 'Final summary', id: 'nd-789' }),
    ].join('\n');
    expect(parseAgyJsonOutput(ndjson)).toEqual({
      text: 'Final summary',
      sessionId: 'nd-789',
    });

    const splitNdjson = [
      JSON.stringify({ type: 'init', session_id: 'init-sess-1' }),
      JSON.stringify({ type: 'message', text: 'Accumulated summary' }),
      JSON.stringify({ type: 'usage', tokens: 42 }),
    ].join('\n');
    expect(parseAgyJsonOutput(splitNdjson)).toEqual({
      text: 'Accumulated summary',
      sessionId: 'init-sess-1',
    });

    expect(parseAgyJsonOutput('Plain text response')).toEqual({
      text: 'Plain text response',
    });
    expect(parseAgyJsonOutput('   ')).toEqual({});
  });
});

describe('AgyExecutor', () => {
  it('passes reply message verbatim as argv without shell interpolation', async () => {
    const cwd = createTempDir();
    const calls: Array<{
      file: string;
      args: readonly string[];
      cwd: string;
    }> = [];
    const runner: CommandRunner = (file, args, options) => {
      calls.push({ file, args, cwd: options.cwd });
      return Promise.resolve({ ok: true, stdout: 'Reply sent\n', stderr: '' });
    };

    const executor = new AgyExecutor({
      agyBin: '/usr/local/bin/agy',
      commandRunner: runner,
    });
    const injectionMessage =
      '$(rm -rf /); `id` && --help "quoted" \'single\'\nnext line';
    const res = await executor.reply({
      sessionId: 'sess-1',
      cwd,
      message: injectionMessage,
    });

    expect(res).toEqual({ output: 'Reply sent' });
    expect(calls).toEqual([
      {
        file: '/usr/local/bin/agy',
        args: ['--conversation', 'sess-1', '-p', injectionMessage],
        cwd,
      },
    ]);
  });

  it('executes handoff summary then child launch in targetCwd', async () => {
    const parentCwd = createTempDir();
    const targetCwd = createTempDir();
    const parentSession = makeSession(parentCwd, { branch: 'feat/auth' });
    const calls: Array<{
      file: string;
      args: readonly string[];
      cwd: string;
    }> = [];

    const runner: CommandRunner = (file, args, options) => {
      calls.push({ file, args, cwd: options.cwd });
      if (calls.length === 1) {
        return Promise.resolve({
          ok: true,
          stdout: JSON.stringify({ summary: 'Auth tests need update.' }),
          stderr: '',
        });
      }
      return Promise.resolve({
        ok: true,
        stdout: JSON.stringify({ session_id: 'child-from-cli' }),
        stderr: '',
      });
    };

    const executor = new AgyExecutor({ commandRunner: runner });
    const res = await executor.handoff({
      parentSession,
      targetCwd,
    });

    expect(res).toEqual({
      childSessionId: 'child-from-cli',
      targetCwd,
      summary: 'Auth tests need update.',
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      file: 'agy',
      args: [
        '--conversation',
        'parent-session-1',
        '-p',
        DEFAULT_HANDOFF_SUMMARY_PROMPT,
        '--output-format',
        'json',
      ],
      cwd: parentCwd,
    });
    expect(calls[1]?.cwd).toBe(targetCwd);
    expect(calls[1]?.args[0]).toBe('-p');
    expect(calls[1]?.args[1]).toContain('Auth tests need update.');
    expect(calls[1]?.args[2]).toBe('--output-format');
    expect(calls[1]?.args[3]).toBe('json');
  });

  it('falls back to generated UUID if child ID is missing or collides with parent', async () => {
    const parentCwd = createTempDir();
    const parentSession = makeSession(parentCwd);
    let callCount = 0;

    const runner: CommandRunner = () => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve({
          ok: true,
          stdout: 'Summary text',
          stderr: '',
        });
      }
      return Promise.resolve({
        ok: true,
        stdout: JSON.stringify({ session_id: parentSession.id }),
        stderr: '',
      });
    };

    const executor = new AgyExecutor({
      commandRunner: runner,
      generateId: () => 'generated-child-uuid',
    });
    const res = await executor.handoff({ parentSession });

    expect(res.childSessionId).toBe('generated-child-uuid');
    expect(res.targetCwd).toBe(parentCwd);
  });

  it('validates cwd and targetCwd before invoking agy', async () => {
    const parentCwd = createTempDir();
    const parentSession = makeSession(parentCwd);
    let invoked = false;
    const runner: CommandRunner = () => {
      invoked = true;
      return Promise.resolve({ ok: true, stdout: '', stderr: '' });
    };

    const executor = new AgyExecutor({ commandRunner: runner });

    await expect(
      executor.reply({
        sessionId: 's1',
        cwd: path.join(parentCwd, 'missing'),
        message: 'hi',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CWD' });

    await expect(
      executor.handoff({
        parentSession,
        targetCwd: 'relative/path',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CWD' });

    await expect(
      executor.handoff({
        parentSession,
        targetCwd: path.join(parentCwd, 'missing-target'),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CWD' });

    expect(invoked).toBe(false);
  });

  it('maps runner errors and empty handoff output cleanly', async () => {
    const cwd = createTempDir();
    const parentSession = makeSession(cwd);

    const makeExecutor = (
      kind: 'not_found' | 'timeout' | 'aborted' | 'max_buffer' | 'exit_error',
    ): AgyExecutor => {
      const runner: CommandRunner = () =>
        Promise.resolve({
          ok: false,
          kind,
          code: kind === 'exit_error' ? 1 : undefined,
          stdout: '',
          stderr: 'cli error',
          message: `mock ${kind}`,
        });
      return new AgyExecutor({ commandRunner: runner });
    };

    await expect(
      makeExecutor('not_found').reply({ sessionId: 's', cwd, message: 'hi' }),
    ).rejects.toMatchObject({ code: 'AGY_NOT_FOUND' });
    await expect(
      makeExecutor('timeout').reply({ sessionId: 's', cwd, message: 'hi' }),
    ).rejects.toMatchObject({ code: 'COMMAND_TIMEOUT' });
    await expect(
      makeExecutor('aborted').reply({ sessionId: 's', cwd, message: 'hi' }),
    ).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    await expect(
      makeExecutor('max_buffer').reply({ sessionId: 's', cwd, message: 'hi' }),
    ).rejects.toMatchObject({ code: 'OUTPUT_TOO_LARGE' });
    await expect(
      makeExecutor('exit_error').reply({ sessionId: 's', cwd, message: 'hi' }),
    ).rejects.toMatchObject({ code: 'AGY_EXEC_ERROR' });

    const emptySummaryExecutor = new AgyExecutor({
      commandRunner: () =>
        Promise.resolve({ ok: true, stdout: '   ', stderr: '' }),
    });
    await expect(
      emptySummaryExecutor.handoff({ parentSession }),
    ).rejects.toMatchObject({ code: 'INVALID_HANDOFF_OUTPUT' });
  });
});
