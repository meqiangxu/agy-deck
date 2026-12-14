import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type SessionState } from '@agy-deck/shared';
import {
  AgyExecutor,
  DEFAULT_HANDOFF_SUMMARY_PROMPT,
  buildHandoffChildPrompt,
  buildHandoffSummaryPrompt,
  parseAgyJsonOutput,
} from './agy-executor.js';
import { type CommandRunner } from './command-runner.js';
import {
  SessionLaunchError,
  type SessionLauncher,
} from './session-launcher.js';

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

  it('prefers explicit session keys over generic id in NDJSON and nested objects', () => {
    const ndjson = [
      JSON.stringify({ type: 'init', session_id: 'conv_real_1' }),
      JSON.stringify({ type: 'message', id: 'msg_999', text: 'Final text' }),
    ].join('\n');
    expect(parseAgyJsonOutput(ndjson)).toEqual({
      text: 'Final text',
      sessionId: 'conv_real_1',
    });

    expect(
      parseAgyJsonOutput(
        JSON.stringify({
          id: 'evt_outer',
          result: { session_id: 'conv_nested', text: 'Nested reply' },
        }),
      ),
    ).toEqual({
      text: 'Nested reply',
      sessionId: 'conv_nested',
    });

    expect(
      parseAgyJsonOutput(
        JSON.stringify({
          id: 'fallback-id-only',
          text: 'Only generic id',
        }),
      ),
    ).toEqual({
      text: 'Only generic id',
      sessionId: 'fallback-id-only',
    });
  });
});

describe('handoff prompt builders', () => {
  it('preserves 4-part summary prompt and appends optional instructions', () => {
    expect(buildHandoffSummaryPrompt()).toBe(DEFAULT_HANDOFF_SUMMARY_PROMPT);
    expect(buildHandoffSummaryPrompt('   ')).toBe(
      DEFAULT_HANDOFF_SUMMARY_PROMPT,
    );

    const withCustom = buildHandoffSummaryPrompt('Focus on auth tests.');
    expect(withCustom).toContain(DEFAULT_HANDOFF_SUMMARY_PROMPT);
    expect(withCustom).toContain('Additional handoff instructions:');
    expect(withCustom).toContain('Focus on auth tests.');
  });

  it('includes optional instructions in buildHandoffChildPrompt', () => {
    const parent = makeSession('/tmp/repo');
    const withoutExtra = buildHandoffChildPrompt(parent, 'Summary text', '  ');
    expect(withoutExtra).not.toContain('Additional handoff instructions:');

    const withExtra = buildHandoffChildPrompt(
      parent,
      'Summary text',
      'Run vitest first',
    );
    expect(withExtra).toContain('Handoff summary:\nSummary text');
    expect(withExtra).toContain(
      'Additional handoff instructions:\nRun vitest first',
    );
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

  it('executes handoff summary then launches child non-blocking in targetCwd', async () => {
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
      return Promise.resolve({
        ok: true,
        stdout: JSON.stringify({ summary: 'Auth tests need update.' }),
        stderr: '',
      });
    };

    const launchCalls: Array<{
      cwd: string;
      prompt: string;
      sessionId?: string;
    }> = [];
    const launchSession: SessionLauncher = (params) => {
      launchCalls.push(params);
      return Promise.resolve({
        sessionId: params.sessionId ?? 'child-from-launcher',
        cwd: params.cwd,
        title: 'Child session',
        pid: 9001,
      });
    };

    const executor = new AgyExecutor({
      commandRunner: runner,
      launchSession,
      generateId: () => 'child-generated-1',
    });
    const res = await executor.handoff({
      parentSession,
      targetCwd,
      prompt: 'Focus on token refresh',
    });

    expect(res).toEqual({
      childSessionId: 'child-generated-1',
      targetCwd: path.resolve(targetCwd),
      summary: 'Auth tests need update.',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      file: 'agy',
      args: [
        '--conversation',
        'parent-session-1',
        '-p',
        buildHandoffSummaryPrompt('Focus on token refresh'),
        '--output-format',
        'json',
      ],
      cwd: path.resolve(parentCwd),
    });
    expect(launchCalls).toHaveLength(1);
    expect(launchCalls[0]?.cwd).toBe(path.resolve(targetCwd));
    expect(launchCalls[0]?.sessionId).toBe('child-generated-1');
    expect(launchCalls[0]?.prompt).toContain('Auth tests need update.');
    expect(launchCalls[0]?.prompt).toContain('Focus on token refresh');
  });

  it('regenerates candidateId before launch if it collides with parentSession.id', async () => {
    const parentCwd = createTempDir();
    const parentSession = makeSession(parentCwd);

    const runner: CommandRunner = () =>
      Promise.resolve({
        ok: true,
        stdout: 'Summary text',
        stderr: '',
      });

    const launchCalls: string[] = [];
    const launchSession: SessionLauncher = (params) => {
      if (params.sessionId) {
        launchCalls.push(params.sessionId);
      }
      return Promise.resolve({
        sessionId: params.sessionId ?? 'fallback',
        cwd: params.cwd,
        title: 'Child',
      });
    };

    const executor = new AgyExecutor({
      commandRunner: runner,
      launchSession,
      generateId: () => parentSession.id,
    });
    const res = await executor.handoff({ parentSession });

    expect(res.childSessionId).not.toBe(parentSession.id);
    expect(launchCalls).toEqual([res.childSessionId]);
    expect(res.targetCwd).toBe(path.resolve(parentCwd));
  });

  it('maps SessionLaunchError and aborts before launching child', async () => {
    const cwd = createTempDir();
    const parentSession = makeSession(cwd);
    const runner: CommandRunner = () =>
      Promise.resolve({ ok: true, stdout: 'Summary', stderr: '' });

    const notFoundExecutor = new AgyExecutor({
      commandRunner: runner,
      launchSession: () =>
        Promise.reject(
          new SessionLaunchError('missing bin', 'LAUNCH_FAILED', 503),
        ),
    });
    await expect(
      notFoundExecutor.handoff({ parentSession }),
    ).rejects.toMatchObject({ code: 'AGY_NOT_FOUND' });

    const execErrExecutor = new AgyExecutor({
      commandRunner: runner,
      launchSession: () =>
        Promise.reject(
          new SessionLaunchError('spawn failed', 'LAUNCH_FAILED', 502),
        ),
    });
    await expect(
      execErrExecutor.handoff({ parentSession }),
    ).rejects.toMatchObject({ code: 'AGY_EXEC_ERROR' });

    const invalidCwdExecutor = new AgyExecutor({
      commandRunner: runner,
      launchSession: () =>
        Promise.reject(new SessionLaunchError('bad cwd', 'INVALID_CWD', 400)),
    });
    await expect(
      invalidCwdExecutor.handoff({ parentSession }),
    ).rejects.toMatchObject({ code: 'INVALID_CWD' });

    const controller = new AbortController();
    const launchSpy = vi.fn();
    const abortingExecutor = new AgyExecutor({
      commandRunner: () => {
        controller.abort();
        return Promise.resolve({ ok: true, stdout: 'Summary', stderr: '' });
      },
      launchSession: launchSpy,
    });
    await expect(
      abortingExecutor.handoff({ parentSession, signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(launchSpy).not.toHaveBeenCalled();
  });

  it('rejects leading "-" and control chars in sessionId before invoking agy', async () => {
    const cwd = createTempDir();
    const runner = vi.fn();
    const executor = new AgyExecutor({
      commandRunner: runner as unknown as CommandRunner,
    });

    await expect(
      executor.reply({ sessionId: '-flag', cwd, message: 'hi' }),
    ).rejects.toMatchObject({ code: 'AGY_EXEC_ERROR' });
    await expect(
      executor.handoff({ parentSession: makeSession(cwd, { id: 'bad\nid' }) }),
    ).rejects.toMatchObject({ code: 'AGY_EXEC_ERROR' });
    expect(runner).not.toHaveBeenCalled();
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
