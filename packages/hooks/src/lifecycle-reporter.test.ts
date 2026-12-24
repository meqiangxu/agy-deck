import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  AGY_DECK_SESSION_ID_ENV,
  ingestStatusRequestSchema,
} from '@agy-deck/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseApprovalInput } from './approval-gate.js';
import {
  MAX_LIFECYCLE_TITLE_LENGTH,
  parseLifecycleInput,
  runLifecycleReporter,
  sanitizeLifecycleTitle,
} from './lifecycle-reporter.js';

const execFileAsync = promisify(execFile);
const hooksPackageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const buildScriptPath = path.join(hooksPackageRoot, 'scripts', 'build.mjs');

function createCaptureWritable(options?: { throwEpipe?: boolean }): {
  stream: Writable;
  readText: () => string;
} {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      if (options?.throwEpipe) {
        const err = new Error('broken pipe') as NodeJS.ErrnoException;
        err.code = 'EPIPE';
        callback(err);
        return;
      }
      chunks.push(
        chunk instanceof Uint8Array
          ? Buffer.from(chunk)
          : Buffer.from(String(chunk)),
      );
      callback();
    },
  });
  return {
    stream,
    readText: () => Buffer.concat(chunks).toString('utf8'),
  };
}

function createStdinStream(input: string): PassThrough {
  const stream = new PassThrough();
  stream.end(input);
  return stream;
}

async function getUnusedPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = http.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(port);
      });
    });
  });
}

async function startHttpServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${String(port)}` };
}

async function stopHttpServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
}

describe('sanitizeLifecycleTitle', () => {
  it('strips control characters, collapses whitespace, and truncates', () => {
    expect(sanitizeLifecycleTitle('  Fix\n\tbug\u0007  now  ')).toBe(
      'Fix bug now',
    );
    expect(sanitizeLifecycleTitle('   \n\t  ')).toBeUndefined();
    expect(sanitizeLifecycleTitle(123)).toBeUndefined();

    const longTitle = 'a'.repeat(MAX_LIFECYCLE_TITLE_LENGTH + 20);
    const truncated = sanitizeLifecycleTitle(longTitle);
    expect(truncated).toBeDefined();
    expect(truncated?.length).toBe(MAX_LIFECYCLE_TITLE_LENGTH);
    expect(truncated?.endsWith('...')).toBe(true);
    expect(sanitizeLifecycleTitle('abcdef', 3)).toBe('abc');
  });
});

describe('parseLifecycleInput', () => {
  it('handles empty, malformed, non-object, unknown event, and missing id', () => {
    expect(parseLifecycleInput('')).toEqual({
      protojsonOutput: '{}',
      ingestPayload: null,
    });
    expect(parseLifecycleInput('{bad')).toEqual({
      protojsonOutput: '{}',
      ingestPayload: null,
    });
    expect(parseLifecycleInput('[]')).toEqual({
      protojsonOutput: '{}',
      ingestPayload: null,
    });
    expect(
      parseLifecycleInput(JSON.stringify({ conversationId: 'conv-1' })),
    ).toEqual({
      protojsonOutput: '{}',
      ingestPayload: null,
    });
    expect(
      parseLifecycleInput(
        JSON.stringify({
          hookEventName: 'UnknownEvent',
          conversationId: 'conv-1',
        }),
      ),
    ).toEqual({
      eventName: 'UnknownEvent',
      protojsonOutput: '{}',
      ingestPayload: null,
    });
    expect(
      parseLifecycleInput(
        JSON.stringify({ hookEventName: 'SessionStart', conversationId: '  ' }),
      ),
    ).toEqual({
      eventName: 'SessionStart',
      protojsonOutput: '{}',
      ingestPayload: null,
    });
    expect(
      parseLifecycleInput(
        JSON.stringify({ hookEventName: 'Stop', conversationId: '-bad' }),
      ),
    ).toEqual({
      eventName: 'Stop',
      protojsonOutput: '{"decision":"allow"}',
      ingestPayload: null,
    });
  });

  it('parses SessionStart and prefers AGY_DECK_SESSION_ID', () => {
    const parsed = parseLifecycleInput(
      JSON.stringify({
        hookEventName: 'SessionStart',
        conversationId: 'conv-stdin',
        workspacePaths: ['', '  ', '/repo/main'],
        lastUserInput: 'Fix\nlint\terrors',
      }),
      '/fallback',
      { [AGY_DECK_SESSION_ID_ENV]: '  corr-1  ' },
    );

    expect(parsed.protojsonOutput).toBe('{}');
    expect(parsed.ingestPayload).toEqual({
      id: 'corr-1',
      cwd: '/repo/main',
      status: 'running',
      title: 'Fix lint errors',
      currentAction: 'Session started',
    });
    expect(ingestStatusRequestSchema.parse(parsed.ingestPayload)).toEqual(
      parsed.ingestPayload,
    );
  });

  it('correlates mixed native and legacy fields with approval-gate', () => {
    for (const fields of [
      {
        sessionId: 'session',
        conversationId: 'conversation',
        workspace: { current_dir: '/repo/subdir' },
      },
      {
        session_id: 'session',
        conversation_id: 'conversation',
        workspace: { project_dir: '/repo/subdir' },
      },
    ]) {
      const common = {
        ...fields,
        workspacePaths: ['/repo'],
      };
      const approval = parseApprovalInput(
        JSON.stringify({ ...common, toolCall: { name: 'edit_file' } }),
      );
      const lifecycle = parseLifecycleInput(
        JSON.stringify({ ...common, hookEventName: 'SessionStart' }),
      );
      expect(approval).toMatchObject({
        sessionId: 'session',
        cwd: '/repo/subdir',
      });
      expect(lifecycle.ingestPayload).toMatchObject({
        id: approval?.sessionId,
        cwd: approval?.cwd,
      });
    }
  });

  it('parses PreInvocation with omitted, zero, and positive invocationNum', () => {
    const omitted = parseLifecycleInput(
      JSON.stringify({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        lastUserInput: 'Build feature',
      }),
      '/repo',
    );
    expect(omitted.ingestPayload).toEqual({
      id: 'conv-1',
      cwd: '/repo',
      status: 'running',
      title: 'Build feature',
      currentAction: 'Thinking...',
    });

    const zero = parseLifecycleInput(
      JSON.stringify({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        invocationNum: 0,
      }),
      '/repo',
    );
    expect(zero.ingestPayload).toEqual({
      id: 'conv-1',
      cwd: '/repo',
      status: 'running',
      currentAction: 'Thinking...',
    });

    const subsequent = parseLifecycleInput(
      JSON.stringify({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        invocationNum: 2,
        lastUserInput: 'Should not overwrite title',
      }),
      '/repo',
    );
    expect(subsequent.ingestPayload).toEqual({
      id: 'conv-1',
      cwd: '/repo',
      status: 'running',
      currentAction: 'Processing tool results...',
    });
  });

  it('parses PostInvocation for idle and running states', () => {
    const idle = parseLifecycleInput(
      JSON.stringify({
        hookEventName: 'PostInvocation',
        conversationId: 'conv-1',
        fullyIdle: true,
      }),
      '/repo',
    );
    expect(idle.ingestPayload).toEqual({
      id: 'conv-1',
      cwd: '/repo',
      status: 'idle',
      currentAction: 'Waiting for input',
    });
    expect(ingestStatusRequestSchema.parse(idle.ingestPayload)).toEqual(
      idle.ingestPayload,
    );

    const running = parseLifecycleInput(
      JSON.stringify({
        hookEventName: 'PostInvocation',
        conversationId: 'conv-1',
        fullyIdle: false,
      }),
      '/repo',
    );
    expect(running.ingestPayload).toEqual({
      id: 'conv-1',
      cwd: '/repo',
      status: 'running',
      currentAction: 'Invocation completed',
    });
  });

  it('parses PostToolUse success and error variants', () => {
    const ok = parseLifecycleInput(
      JSON.stringify({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        toolCall: { name: 'run_command' },
        error: {},
      }),
      '/repo',
    );
    expect(ok.ingestPayload).toEqual({
      id: 'conv-1',
      cwd: '/repo',
      status: 'running',
      currentAction: 'Completed tool: run_command',
    });

    const okNoName = parseLifecycleInput(
      JSON.stringify({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        error: '',
      }),
      '/repo',
    );
    expect(okNoName.ingestPayload).toEqual({
      id: 'conv-1',
      cwd: '/repo',
      status: 'running',
      currentAction: 'Tool completed',
    });

    const errStr = parseLifecycleInput(
      JSON.stringify({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        tool_name: 'edit_file',
        error: 'permission denied',
      }),
      '/repo',
    );
    expect(errStr.ingestPayload).toEqual({
      id: 'conv-1',
      cwd: '/repo',
      status: 'error',
      currentAction: 'Tool failed: edit_file',
    });

    const errObj = parseLifecycleInput(
      JSON.stringify({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        error: { message: 'boom' },
      }),
      '/repo',
    );
    expect(errObj.ingestPayload).toEqual({
      id: 'conv-1',
      cwd: '/repo',
      status: 'error',
      currentAction: 'Tool failed',
    });
    expect(ingestStatusRequestSchema.parse(errObj.ingestPayload)).toEqual(
      errObj.ingestPayload,
    );
  });

  it('parses Stop terminationReason variants and emits allow decision', () => {
    const done = parseLifecycleInput(
      JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
      }),
      '/repo',
    );
    expect(done.protojsonOutput).toBe('{"decision":"allow"}');
    expect(done.ingestPayload).toEqual({
      id: 'conv-1',
      cwd: '/repo',
      status: 'done',
      currentAction: 'Turn completed',
    });

    const canceled = parseLifecycleInput(
      JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        terminationReason: 'user_canceled',
      }),
      '/repo',
    );
    expect(canceled.protojsonOutput).toBe('{"decision":"allow"}');
    expect(canceled.ingestPayload).toEqual({
      id: 'conv-1',
      cwd: '/repo',
      status: 'idle',
      currentAction: 'Canceled by user',
    });

    const errored = parseLifecycleInput(
      JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        terminationReason: 'ERROR',
      }),
      '/repo',
    );
    expect(errored.protojsonOutput).toBe('{"decision":"allow"}');
    expect(errored.ingestPayload).toEqual({
      id: 'conv-1',
      cwd: '/repo',
      status: 'error',
      currentAction: 'Session ended with error',
    });
    expect(ingestStatusRequestSchema.parse(errored.ingestPayload)).toEqual(
      errored.ingestPayload,
    );
  });
});

describe('runLifecycleReporter', () => {
  it('posts parsed status payload to a live daemon HTTP server', async () => {
    const received: string[] = [];
    const { server, baseUrl } = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on('end', () => {
        received.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });

    try {
      const stdout = createCaptureWritable();
      const result = await runLifecycleReporter({
        stdin: createStdinStream(
          JSON.stringify({
            hookEventName: 'Stop',
            conversationId: 'conv-live',
            workspacePaths: ['/repo/live'],
          }),
        ),
        stdout: stdout.stream,
        baseUrl,
      });

      expect(result.posted).toBe(true);
      expect(result.stdoutText).toBe('{"decision":"allow"}\n');
      expect(JSON.parse(stdout.readText())).toEqual({ decision: 'allow' });
      expect(received).toHaveLength(1);
      expect(
        ingestStatusRequestSchema.parse(JSON.parse(received[0] ?? '')),
      ).toEqual({
        id: 'conv-live',
        cwd: '/repo/live',
        status: 'done',
        currentAction: 'Turn completed',
      });
    } finally {
      await stopHttpServer(server);
    }
  });

  it('fails open when daemon is offline or tarpits beyond 200ms', async () => {
    const offlinePort = await getUnusedPort();
    const offlineStdout = createCaptureWritable();
    const offlineResult = await runLifecycleReporter({
      stdin: createStdinStream(
        JSON.stringify({
          hookEventName: 'SessionStart',
          conversationId: 'conv-off',
          workspacePaths: ['/repo'],
        }),
      ),
      stdout: offlineStdout.stream,
      baseUrl: `http://127.0.0.1:${String(offlinePort)}`,
    });
    expect(offlineResult.posted).toBe(false);
    expect(offlineStdout.readText()).toBe('{}\n');

    const { server, baseUrl } = await startHttpServer(() => {
      // Intentionally never respond (tarpit).
    });
    try {
      const stdout = createCaptureWritable();
      const started = Date.now();
      const result = await runLifecycleReporter({
        stdin: createStdinStream(
          JSON.stringify({
            hookEventName: 'PostInvocation',
            conversationId: 'conv-slow',
            fullyIdle: true,
          }),
        ),
        stdout: stdout.stream,
        baseUrl,
        timeoutMs: 120,
      });
      const elapsed = Date.now() - started;
      expect(result.posted).toBe(false);
      expect(stdout.readText()).toBe('{}\n');
      expect(elapsed).toBeLessThan(1000);
    } finally {
      await stopHttpServer(server);
    }
  });

  it('charges stdin time against the 200ms transport budget', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      const stdin = new PassThrough();
      const transport = vi.fn().mockResolvedValue(true);
      const pending = runLifecycleReporter({
        stdin,
        stdout: createCaptureWritable().stream,
        env: {},
        transport,
      });
      vi.advanceTimersByTime(150);
      stdin.end(
        JSON.stringify({
          hookEventName: 'Stop',
          conversationId: 'conv-slow-input',
        }),
      );
      expect((await pending).posted).toBe(true);
      expect(transport).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ timeoutMs: 50 }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('catches unexpected transport rejection and ignores EPIPE', async () => {
    const stdout = createCaptureWritable({ throwEpipe: true });
    const transport = vi.fn().mockRejectedValue(new Error('network boom'));

    const result = await runLifecycleReporter({
      stdin: createStdinStream(
        JSON.stringify({
          hookEventName: 'SessionStart',
          conversationId: 'conv-err',
        }),
      ),
      stdout: stdout.stream,
      transport,
    });

    expect(result.posted).toBe(false);
    expect(result.stdoutText).toBe('{}\n');
  });

  it('times out and emits valid protojson on open unclosed stdin', async () => {
    const stdin = new PassThrough();
    const unrefSpy = vi.fn();
    (stdin as unknown as { unref?: () => void }).unref = unrefSpy;
    const stdout = createCaptureWritable();
    const transport = vi.fn();

    const started = Date.now();
    const result = await runLifecycleReporter({
      stdin,
      stdout: stdout.stream,
      stdinTimeoutMs: 40,
      transport,
    });
    const elapsed = Date.now() - started;

    expect(result.stdoutText).toBe('{}\n');
    expect(stdout.readText()).toBe('{}\n');
    expect(result.posted).toBe(false);
    expect(transport).not.toHaveBeenCalled();
    expect(unrefSpy).toHaveBeenCalled();
    expect(elapsed).toBeLessThan(500);
  });
});

describe('bundled lifecycle-reporter CLI', () => {
  let tmpDir: string;
  let binPath: string;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agy-lifecycle-build-'));
    await execFileAsync(process.execPath, [
      buildScriptPath,
      '--out-dir',
      tmpDir,
    ]);
    binPath = path.join(tmpDir, 'lifecycle-reporter.js');
  });

  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('builds a small executable zero-Zod bundle', async () => {
    const fileStat = await stat(binPath);
    expect(fileStat.mode & 0o111).toBeTruthy();
    expect(fileStat.size).toBeLessThan(25_000);

    const content = await readFile(binPath, 'utf8');
    expect(content.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(content.toLowerCase().includes('zoderror')).toBe(false);
  });

  it('exits even if the daemon never finishes the response body', async () => {
    let received = false;
    const { server, baseUrl } = await startHttpServer((req, res) => {
      req.resume();
      received = true;
      res.writeHead(200);
      res.flushHeaders();
    });
    try {
      const child = execFileAsync(process.execPath, [binPath], {
        env: { ...process.env, AGY_DECK_DAEMON_URL: baseUrl },
        timeout: 2000,
      });
      child.child.stdin?.end(
        JSON.stringify({
          hookEventName: 'Stop',
          conversationId: 'conv-stalled-body',
        }),
      );
      const { stdout, stderr } = await child;
      expect(received).toBe(true);
      expect(stdout).toBe('{"decision":"allow"}\n');
      expect(stderr).toBe('');
    } finally {
      await stopHttpServer(server);
    }
  });

  it('emits strict protojson with zero stderr for SessionStart and Stop', async () => {
    const unusedPort = await getUnusedPort();

    const runCli = (
      payload: string,
    ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [binPath], {
          env: {
            ...process.env,
            AGY_DECK_DAEMON_URL: `http://127.0.0.1:${String(unusedPort)}`,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.on('close', (code) => {
          resolve({ code, stdout, stderr });
        });
        child.stdin.end(payload);
      });

    const startRes = await runCli(
      JSON.stringify({
        hookEventName: 'SessionStart',
        conversationId: 'conv-e2e',
        workspacePaths: ['/repo'],
      }),
    );
    expect(startRes.code).toBe(0);
    expect(startRes.stderr).toBe('');
    expect(JSON.parse(startRes.stdout)).toEqual({});

    const stopRes = await runCli(
      JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'conv-e2e',
      }),
    );
    expect(stopRes.code).toBe(0);
    expect(stopRes.stderr).toBe('');
    expect(JSON.parse(stopRes.stdout)).toEqual({ decision: 'allow' });
  });
});
