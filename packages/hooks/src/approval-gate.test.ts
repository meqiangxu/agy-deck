import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
  type ApprovalDecideResponse,
  type ApprovalRequest,
  type ApprovalWaitResponse,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  approvalDecideRequestSchema,
  approvalDecideResponseSchema,
  approvalWaitRequestSchema,
  hookDecisionOutputSchema,
} from '@agy-deck/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  buildFallbackDecision,
  computeTransportTimeoutMs,
  isSelfBypassTool,
  parseApprovalInput,
  parseApprovalWaitResponse,
  requestApprovalFromDaemon,
  resolveApprovalEndpoint,
  resolveApprovalFallbackMode,
  resolveApprovalTimeoutMs,
  runApprovalGate,
  toHookDecisionOutput,
} from './approval-gate.js';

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

describe('parseApprovalInput', () => {
  it('parses canonical camelCase PreToolUse payloads', () => {
    const parsed = parseApprovalInput(
      JSON.stringify({
        sessionId: 'sess-123',
        cwd: '/tmp/repo',
        toolName: 'run_command',
        toolInput: { command: 'pnpm test' },
        timeoutMs: 15_000,
      }),
    );

    expect(parsed).toEqual({
      sessionId: 'sess-123',
      cwd: '/tmp/repo',
      toolName: 'run_command',
      toolInput: { command: 'pnpm test' },
      timeoutMs: 15_000,
    });
    expect(approvalWaitRequestSchema.parse(parsed)).toEqual(parsed);
  });

  it('supports snake_case and nested workspace/tool aliases', () => {
    const parsed = parseApprovalInput(
      JSON.stringify({
        session_id: '  sess-snake  ',
        workspace: { current_dir: '/tmp/ws' },
        tool: { name: 'edit_file', input: '{"path":"a.ts"}' },
        timeout_ms: DEFAULT_APPROVAL_TIMEOUT_MS + 50_000,
      }),
    );

    expect(parsed).toEqual({
      sessionId: 'sess-snake',
      cwd: '/tmp/ws',
      toolName: 'edit_file',
      toolInput: { path: 'a.ts' },
      timeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
    });
  });

  it('prefers valid AGY_DECK_SESSION_ID over stdin IDs and rejects invalid IDs', () => {
    const overridden = parseApprovalInput(
      JSON.stringify({
        sessionId: 'stdin-sess',
        cwd: '/tmp/ws',
        toolName: 'run_command',
      }),
      '/tmp/ws',
      { [AGY_DECK_SESSION_ID_ENV]: '  daemon-corr-1  ' },
    );
    expect(overridden?.sessionId).toBe('daemon-corr-1');

    const supplied = parseApprovalInput(
      JSON.stringify({ cwd: '/tmp/ws', toolName: 'run_command' }),
      '/tmp/ws',
      { [AGY_DECK_SESSION_ID_ENV]: 'daemon-corr-2' },
    );
    expect(supplied?.sessionId).toBe('daemon-corr-2');

    const invalidEnvFallback = parseApprovalInput(
      JSON.stringify({
        conversation_id: 'conv-fallback',
        cwd: '/tmp/ws',
        toolName: 'run_command',
      }),
      '/tmp/ws',
      { [AGY_DECK_SESSION_ID_ENV]: '-evil' },
    );
    expect(invalidEnvFallback?.sessionId).toBe('conv-fallback');

    const invalidStdin = parseApprovalInput(
      JSON.stringify({
        sessionId: '-bad',
        cwd: '/tmp/ws',
        toolName: 'run_command',
      }),
      '/tmp/ws',
      {},
    );
    expect(invalidStdin).toBeNull();
  });

  it('normalizes omitted, null, string, and array toolInput values', () => {
    expect(
      parseApprovalInput(
        JSON.stringify({ sessionId: 's1', toolName: 't1' }),
        '/tmp/fallback',
      ),
    ).toEqual({
      sessionId: 's1',
      cwd: '/tmp/fallback',
      toolName: 't1',
      toolInput: {},
    });

    expect(
      parseApprovalInput(
        JSON.stringify({
          sessionId: 's2',
          toolName: 't2',
          toolInput: null,
        }),
        '/tmp/fallback',
      )?.toolInput,
    ).toEqual({});

    expect(
      parseApprovalInput(
        JSON.stringify({
          sessionId: 's3',
          toolName: 't3',
          args: 'ls -la',
        }),
        '/tmp/fallback',
      )?.toolInput,
    ).toEqual({ raw: 'ls -la' });

    expect(
      parseApprovalInput(
        JSON.stringify({
          sessionId: 's4',
          toolName: 't4',
          arguments: ['a', 'b'],
        }),
        '/tmp/fallback',
      )?.toolInput,
    ).toEqual({ value: ['a', 'b'] });
  });

  it('returns null for empty, malformed, or incomplete inputs', () => {
    expect(parseApprovalInput('')).toBeNull();
    expect(parseApprovalInput('   ')).toBeNull();
    expect(parseApprovalInput('{bad json')).toBeNull();
    expect(parseApprovalInput('[]')).toBeNull();
    expect(parseApprovalInput(JSON.stringify({ toolName: 'bash' }))).toBeNull();
    expect(parseApprovalInput(JSON.stringify({ sessionId: 's1' }))).toBeNull();
    expect(
      parseApprovalInput(JSON.stringify({ sessionId: '  ', toolName: 'bash' })),
    ).toBeNull();
  });
});

describe('endpoint, timeout, fallback policy & response parser', () => {
  it('resolves approval endpoints with env precedence and safe fallback', () => {
    expect(resolveApprovalEndpoint({ env: {} })).toBe(
      'http://127.0.0.1:4099/api/approvals/wait',
    );
    expect(
      resolveApprovalEndpoint({
        env: { AGY_DECK_DAEMON_URL: 'http://127.0.0.1:4555' },
      }),
    ).toBe('http://127.0.0.1:4555/api/approvals/wait');
    expect(
      resolveApprovalEndpoint({
        env: { AGY_DECK_HOST: 'localhost', AGY_DECK_PORT: '4666' },
      }),
    ).toBe('http://localhost:4666/api/approvals/wait');
    expect(
      resolveApprovalEndpoint({
        env: { AGY_DECK_DAEMON_URL: 'ftp://invalid.local' },
      }),
    ).toBe('http://127.0.0.1:4099/api/approvals/wait');
  });

  it('resolves approval timeout with env and default fallback', () => {
    expect(resolveApprovalTimeoutMs({ env: {} })).toBe(
      DEFAULT_APPROVAL_TIMEOUT_MS,
    );
    expect(
      resolveApprovalTimeoutMs({
        env: { AGY_DECK_APPROVAL_TIMEOUT_MS: '12500' },
      }),
    ).toBe(12_500);
    expect(
      resolveApprovalTimeoutMs({
        env: { AGY_DECK_APPROVAL_TIMEOUT_MS: '-5' },
      }),
    ).toBe(DEFAULT_APPROVAL_TIMEOUT_MS);
    expect(
      resolveApprovalTimeoutMs({
        env: { AGY_DECK_APPROVAL_TIMEOUT_MS: 'abc' },
      }),
    ).toBe(DEFAULT_APPROVAL_TIMEOUT_MS);
  });

  it('resolves fallback mode and builds fallback decisions', () => {
    expect(resolveApprovalFallbackMode({ env: {} })).toBe('allow');
    expect(
      resolveApprovalFallbackMode({
        env: { AGY_DECK_APPROVAL_FALLBACK: 'DENY' },
      }),
    ).toBe('deny');
    expect(
      resolveApprovalFallbackMode({
        env: { AGY_DECK_APPROVAL_FALLBACK: 'passthrough' },
      }),
    ).toBe('passthrough');
    expect(
      resolveApprovalFallbackMode({
        env: { AGY_DECK_APPROVAL_FALLBACK: 'unknown' },
      }),
    ).toBe('allow');

    expect(buildFallbackDecision('allow', 'offline')).toEqual({
      decision: 'allow',
    });
    expect(buildFallbackDecision('deny', 'Daemon offline')).toEqual({
      decision: 'deny',
      reason: 'Daemon offline',
    });
    expect(buildFallbackDecision('passthrough', 'Daemon offline')).toBeNull();
  });

  it('parses valid ApprovalWaitResponse payloads and rejects invalid ones', () => {
    const id = randomUUID();
    const approved = parseApprovalWaitResponse(
      JSON.stringify({
        approvalId: ` ${id} `,
        status: 'approved',
        decision: 'allow',
      }),
    );
    expect(approved).toEqual({
      approvalId: id,
      status: 'approved',
      decision: 'allow',
    });
    expect(approved).not.toBeNull();
    if (approved) {
      expect(toHookDecisionOutput(approved)).toEqual({
        decision: 'allow',
      });
    }

    const rejected = parseApprovalWaitResponse(
      JSON.stringify({
        approvalId: id,
        status: 'rejected',
        decision: 'deny',
        reason: 'Unsafe command',
      }),
    );
    expect(rejected).not.toBeNull();
    if (rejected) {
      expect(toHookDecisionOutput(rejected)).toEqual({
        decision: 'deny',
        reason: 'Unsafe command',
      });
    }

    const timedOutDeny = parseApprovalWaitResponse(
      JSON.stringify({
        approvalId: id,
        status: 'timeout',
        decision: 'deny',
      }),
    );
    expect(timedOutDeny).not.toBeNull();
    if (timedOutDeny) {
      expect(toHookDecisionOutput(timedOutDeny)).toEqual({
        decision: 'deny',
        reason: 'Approval request timed out',
      });
    }

    const timedOutAllow = parseApprovalWaitResponse(
      JSON.stringify({
        approvalId: id,
        status: 'timeout',
        decision: 'allow',
      }),
    );
    expect(timedOutAllow).not.toBeNull();
    if (timedOutAllow) {
      expect(toHookDecisionOutput(timedOutAllow)).toEqual({
        decision: 'allow',
      });
    }

    expect(parseApprovalWaitResponse('{bad')).toBeNull();
    expect(
      parseApprovalWaitResponse(
        JSON.stringify({
          approvalId: 'not-a-uuid',
          status: 'approved',
          decision: 'allow',
        }),
      ),
    ).toBeNull();
    expect(
      parseApprovalWaitResponse(
        JSON.stringify({
          approvalId: id,
          status: 'pending',
          decision: 'allow',
        }),
      ),
    ).toBeNull();
    expect(
      parseApprovalWaitResponse(
        JSON.stringify({
          approvalId: id,
          status: 'approved',
          decision: 'deny',
        }),
      ),
    ).toBeNull();
    expect(
      parseApprovalWaitResponse(
        JSON.stringify({
          approvalId: id,
          status: 'rejected',
          decision: 'allow',
        }),
      ),
    ).toBeNull();
    expect(
      parseApprovalWaitResponse(
        JSON.stringify({
          approvalId: id,
          status: 'rejected',
          decision: 'deny',
          reason: 123,
        }),
      ),
    ).toBeNull();
  });
});

describe('runApprovalGate & requestApprovalFromDaemon integration', () => {
  const payload = {
    sessionId: 'sess-int-1',
    cwd: '/tmp/project',
    toolName: 'run_command',
    toolInput: { command: 'ls' },
  };

  it('degrades safely when daemon is offline across all fallback modes', async () => {
    const unusedPort = await getUnusedPort();
    const baseUrl = `http://127.0.0.1:${String(unusedPort)}`;
    const rawStdin = JSON.stringify(payload);

    const allowOut = createCaptureWritable();
    const allowRes = await runApprovalGate({
      stdin: createStdinStream(rawStdin),
      stdout: allowOut.stream,
      baseUrl,
      env: {},
    });
    expect(allowRes.outcome).toBe('fallback');
    expect(allowOut.readText()).toBe('{"decision":"allow"}\n');

    const denyOut = createCaptureWritable();
    const denyRes = await runApprovalGate({
      stdin: createStdinStream(rawStdin),
      stdout: denyOut.stream,
      baseUrl,
      env: { AGY_DECK_APPROVAL_FALLBACK: 'deny' },
    });
    expect(denyRes.outcome).toBe('fallback');
    expect(
      hookDecisionOutputSchema.parse(JSON.parse(denyOut.readText())),
    ).toMatchObject({ decision: 'deny' });

    const passOut = createCaptureWritable();
    const passRes = await runApprovalGate({
      stdin: createStdinStream(rawStdin),
      stdout: passOut.stream,
      baseUrl,
      env: { AGY_DECK_APPROVAL_FALLBACK: 'passthrough' },
    });
    expect(passRes.outcome).toBe('fallback');
    expect(passOut.readText()).toBe('');
  });

  it('forwards env.AGY_DECK_SESSION_ID in runApprovalGate', async () => {
    const out = createCaptureWritable();
    const transport = vi.fn().mockResolvedValue({
      ok: true,
      response: {
        approvalId: randomUUID(),
        status: 'approved',
        decision: 'allow',
      },
    });

    const res = await runApprovalGate({
      stdin: createStdinStream(JSON.stringify(payload)),
      stdout: out.stream,
      baseUrl: 'http://127.0.0.1:4099',
      env: { [AGY_DECK_SESSION_ID_ENV]: 'gate-corr-1' },
      transport,
    });

    expect(res.outcome).toBe('decided');
    expect(transport).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'gate-corr-1' }),
      expect.any(Object),
    );
  });

  it('handles HTTP errors, invalid JSON, oversize, and abrupt close', async () => {
    const httpErrServer = await startHttpServer((_req, res) => {
      res.statusCode = 500;
      res.end('Internal Error');
    });
    try {
      const result = await requestApprovalFromDaemon(payload, {
        endpoint: `${httpErrServer.baseUrl}/api/approvals/wait`,
        timeoutMs: 2_000,
      });
      expect(result).toMatchObject({ ok: false, code: 'http_status' });
    } finally {
      await stopHttpServer(httpErrServer.server);
    }

    const badJsonServer = await startHttpServer((_req, res) => {
      res.statusCode = 200;
      res.end('not json');
    });
    try {
      const result = await requestApprovalFromDaemon(payload, {
        endpoint: `${badJsonServer.baseUrl}/api/approvals/wait`,
        timeoutMs: 2_000,
      });
      expect(result).toMatchObject({ ok: false, code: 'invalid_response' });
    } finally {
      await stopHttpServer(badJsonServer.server);
    }

    const inconsistentServer = await startHttpServer((_req, res) => {
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          approvalId: randomUUID(),
          status: 'approved',
          decision: 'deny',
        }),
      );
    });
    try {
      const result = await requestApprovalFromDaemon(payload, {
        endpoint: `${inconsistentServer.baseUrl}/api/approvals/wait`,
        timeoutMs: 2_000,
      });
      expect(result).toMatchObject({ ok: false, code: 'invalid_response' });
    } finally {
      await stopHttpServer(inconsistentServer.server);
    }

    const oversizeServer = await startHttpServer((_req, res) => {
      res.statusCode = 200;
      res.end('x'.repeat(2048));
    });
    try {
      const result = await requestApprovalFromDaemon(payload, {
        endpoint: `${oversizeServer.baseUrl}/api/approvals/wait`,
        timeoutMs: 2_000,
        maxResponseBytes: 256,
      });
      expect(result).toMatchObject({ ok: false, code: 'invalid_response' });
    } finally {
      await stopHttpServer(oversizeServer.server);
    }

    const abruptServer = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': '500' });
      res.write('{"partial":');
      res.socket?.destroy();
    });
    try {
      const result = await requestApprovalFromDaemon(payload, {
        endpoint: `${abruptServer.baseUrl}/api/approvals/wait`,
        timeoutMs: 2_000,
      });
      expect(result).toMatchObject({ ok: false, code: 'network' });
    } finally {
      await stopHttpServer(abruptServer.server);
    }
  });

  it('keeps client transport timer strictly greater than payload timeoutMs', async () => {
    expect(computeTransportTimeoutMs(300_000)).toBeGreaterThan(300_000);
    expect(computeTransportTimeoutMs(100)).toBeGreaterThan(100);

    let capturedTimeoutMs: number | undefined;
    const delayedServer = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const parsed = approvalWaitRequestSchema.parse(
          JSON.parse(Buffer.concat(chunks).toString('utf8')),
        );
        capturedTimeoutMs = parsed.timeoutMs;
        setTimeout(() => {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              approvalId: randomUUID(),
              status: 'timeout',
              decision: 'deny',
            }),
          );
        }, 70);
      });
    });

    try {
      const result = await requestApprovalFromDaemon(payload, {
        endpoint: `${delayedServer.baseUrl}/api/approvals/wait`,
        timeoutMs: 50,
      });
      expect(capturedTimeoutMs).toBe(50);
      expect(result).toMatchObject({
        ok: true,
        response: { status: 'timeout', decision: 'deny' },
      });
    } finally {
      await stopHttpServer(delayedServer.server);
    }
  });

  it('enforces wall-clock timeout and handles invalid endpoints', async () => {
    const tarpitServer = await startHttpServer((_req, _res) => {
      // Intentionally never respond.
    });
    try {
      const result = await requestApprovalFromDaemon(payload, {
        endpoint: `${tarpitServer.baseUrl}/api/approvals/wait`,
        timeoutMs: 50,
      });
      expect(result).toMatchObject({ ok: false, code: 'timeout' });
    } finally {
      await stopHttpServer(tarpitServer.server);
    }

    expect(
      await requestApprovalFromDaemon(payload, { endpoint: 'not-a-url' }),
    ).toMatchObject({ ok: false, code: 'invalid_endpoint' });
    expect(
      await requestApprovalFromDaemon(payload, {
        endpoint: 'ftp://127.0.0.1:4099/api/approvals/wait',
      }),
    ).toMatchObject({ ok: false, code: 'invalid_endpoint' });
  });

  it('handles throwing custom transport and EPIPE on stdout', async () => {
    const capture = createCaptureWritable({ throwEpipe: true });
    const res = await runApprovalGate({
      stdin: createStdinStream(JSON.stringify(payload)),
      stdout: capture.stream,
      transport: () => Promise.reject(new Error('boom')),
    });
    expect(res.outcome).toBe('fallback');
    expect(res.stdoutText).toBe('{"decision":"allow"}\n');
  });

  it('aborts cleanly during stdin read and in-flight HTTP wait', async () => {
    const stdinController = new AbortController();
    const openStdin = new PassThrough();
    const stdinCapture = createCaptureWritable();
    const stdinRun = runApprovalGate({
      stdin: openStdin,
      stdout: stdinCapture.stream,
      signal: stdinController.signal,
    });
    stdinController.abort();
    const stdinResult = await stdinRun;
    expect(stdinResult.outcome).toBe('aborted');
    expect(stdinCapture.readText()).toBe('');

    const hangingServer = await startHttpServer((_req, _res) => {
      // Keep connection open until client aborts.
    });
    try {
      const httpController = new AbortController();
      const httpCapture = createCaptureWritable();
      const httpRun = runApprovalGate({
        stdin: createStdinStream(JSON.stringify(payload)),
        stdout: httpCapture.stream,
        baseUrl: hangingServer.baseUrl,
        timeoutMs: 10_000,
        signal: httpController.signal,
      });
      setTimeout(() => {
        httpController.abort();
      }, 30);
      const httpResult = await httpRun;
      expect(httpResult.outcome).toBe('aborted');
      expect(httpCapture.readText()).toBe('');
    } finally {
      await stopHttpServer(hangingServer.server);
    }
  });

  it('preserves timeout precedence options > env > payload > omitted', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const capturedTimeouts: number[] = [];
    const server = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const rawJson = JSON.parse(
          Buffer.concat(chunks).toString('utf8'),
        ) as Record<string, unknown>;
        capturedBodies.push(rawJson);
        const parsed = approvalWaitRequestSchema.parse(rawJson);
        capturedTimeouts.push(parsed.timeoutMs ?? -1);
        const delayMs = parsed.timeoutMs === 120 ? 60 : 5;
        setTimeout(() => {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              approvalId: randomUUID(),
              status: 'approved',
              decision: 'allow',
            }),
          );
        }, delayMs);
      });
    });

    try {
      const endpoint = `${server.baseUrl}/api/approvals/wait`;

      // 1. options.timeoutMs (120) overrides smaller payload.timeoutMs (30).
      const r1 = await requestApprovalFromDaemon(
        { ...payload, timeoutMs: 30 },
        { endpoint, timeoutMs: 120 },
      );
      expect(r1.ok).toBe(true);
      expect(capturedTimeouts.at(-1)).toBe(120);

      // 2. options.timeoutMs (40) overrides larger payload.timeoutMs (200).
      const r2 = await requestApprovalFromDaemon(
        { ...payload, timeoutMs: 200 },
        { endpoint, timeoutMs: 40 },
      );
      expect(r2.ok).toBe(true);
      expect(capturedTimeouts.at(-1)).toBe(40);

      // 3. AGY_DECK_APPROVAL_TIMEOUT_MS overrides smaller payload.timeoutMs.
      const r3 = await requestApprovalFromDaemon(
        { ...payload, timeoutMs: 30 },
        { endpoint, env: { AGY_DECK_APPROVAL_TIMEOUT_MS: '120' } },
      );
      expect(r3.ok).toBe(true);
      expect(capturedTimeouts.at(-1)).toBe(120);

      const gateOut = createCaptureWritable();
      const gateRes = await runApprovalGate({
        stdin: createStdinStream(JSON.stringify({ ...payload, timeoutMs: 30 })),
        stdout: gateOut.stream,
        baseUrl: server.baseUrl,
        env: { AGY_DECK_APPROVAL_TIMEOUT_MS: '120' },
      });
      expect(gateRes.outcome).toBe('decided');
      expect(capturedTimeouts.at(-1)).toBe(120);

      // 4. options.timeoutMs overrides AGY_DECK_APPROVAL_TIMEOUT_MS.
      const r4 = await requestApprovalFromDaemon(
        { ...payload, timeoutMs: 30 },
        {
          endpoint,
          timeoutMs: 90,
          env: { AGY_DECK_APPROVAL_TIMEOUT_MS: '120' },
        },
      );
      expect(r4.ok).toBe(true);
      expect(capturedTimeouts.at(-1)).toBe(90);

      // 5. Fallback to payload.timeoutMs when neither options nor env is set.
      const r5 = await requestApprovalFromDaemon(
        { ...payload, timeoutMs: 75 },
        { endpoint, env: {} },
      );
      expect(r5.ok).toBe(true);
      expect(capturedTimeouts.at(-1)).toBe(75);

      // 6. Overrides exceeding DEFAULT_APPROVAL_TIMEOUT_MS are clamped.
      const r6 = await requestApprovalFromDaemon(
        { ...payload, timeoutMs: 30 },
        { endpoint, timeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS + 60_000 },
      );
      expect(r6.ok).toBe(true);
      expect(capturedTimeouts.at(-1)).toBe(DEFAULT_APPROVAL_TIMEOUT_MS);

      // 7. Omits timeoutMs when no option, env, or payload timeout is set,
      // even if process.env is stubbed while env: {} is passed.
      vi.stubEnv('AGY_DECK_APPROVAL_TIMEOUT_MS', '999');
      try {
        const r7 = await requestApprovalFromDaemon(payload, {
          endpoint,
          env: {},
        });
        expect(r7.ok).toBe(true);
        const r7Body = capturedBodies.at(-1);
        expect(r7Body).toBeDefined();
        if (r7Body) {
          expect(Object.hasOwn(r7Body, 'timeoutMs')).toBe(false);
        }

        const gateUnsetOut = createCaptureWritable();
        const gateUnsetRes = await runApprovalGate({
          stdin: createStdinStream(JSON.stringify(payload)),
          stdout: gateUnsetOut.stream,
          baseUrl: server.baseUrl,
          env: {},
        });
        expect(gateUnsetRes.outcome).toBe('decided');
        const gateUnsetBody = capturedBodies.at(-1);
        expect(gateUnsetBody).toBeDefined();
        if (gateUnsetBody) {
          expect(Object.hasOwn(gateUnsetBody, 'timeoutMs')).toBe(false);
        }
      } finally {
        vi.unstubAllEnvs();
      }
    } finally {
      await stopHttpServer(server.server);
    }
  });
});

interface PendingEntry {
  approval: ApprovalRequest;
  resolve: (response: ApprovalWaitResponse) => void;
}

describe('bundled approval-gate CLI E2E', () => {
  let tempDir = '';
  let approvalGateBinPath = '';

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'agy-approval-gate-e2e-'));
    await execFileAsync(process.execPath, [
      buildScriptPath,
      '--out-dir',
      tempDir,
    ]);
    approvalGateBinPath = path.join(tempDir, 'approval-gate.js');
  });

  afterAll(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  function startMockDaemon(): Promise<{
    server: http.Server;
    baseUrl: string;
    pending: Map<string, PendingEntry>;
    waitForPendingCount: (count: number) => Promise<string>;
    waitForAbortedCount: (count: number) => Promise<void>;
  }> {
    const pending = new Map<string, PendingEntry>();
    const waitListeners: Array<(id: string) => void> = [];
    let abortedCount = 0;
    const abortListeners: Array<() => void> = [];

    const readBody = (req: http.IncomingMessage): Promise<string> =>
      new Promise((resolve) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          resolve(Buffer.concat(chunks).toString('utf8'));
        });
      });

    return startHttpServer((req, res) => {
      void (async () => {
        if (req.method === 'POST' && req.url === '/api/approvals/wait') {
          const raw = await readBody(req);
          const parsed = approvalWaitRequestSchema.parse(JSON.parse(raw));
          const approvalId = randomUUID();
          const approval: ApprovalRequest = {
            id: approvalId,
            sessionId: parsed.sessionId,
            cwd: parsed.cwd,
            toolName: parsed.toolName,
            toolInput: parsed.toolInput,
            status: 'pending',
            createdAt: Date.now(),
          };

          const waiter = new Promise<ApprovalWaitResponse>((resolve) => {
            pending.set(approvalId, { approval, resolve });
            for (const listener of waitListeners.splice(0)) {
              listener(approvalId);
            }
          });

          res.on('close', () => {
            if (!res.writableEnded) {
              pending.delete(approvalId);
              abortedCount += 1;
              for (const listener of abortListeners.splice(0)) {
                listener();
              }
            }
          });

          const decision = await waiter;
          if (!res.destroyed) {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(decision));
          }
          return;
        }

        const decideMatch = /^\/api\/approvals\/([^/]+)\/decide$/.exec(
          req.url ?? '',
        );
        const rawApprovalId = decideMatch?.[1];
        if (req.method === 'POST' && rawApprovalId !== undefined) {
          const approvalId = decodeURIComponent(rawApprovalId);
          const entry = pending.get(approvalId);
          if (!entry) {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'Not found' }));
            return;
          }
          const raw = await readBody(req);
          const body = approvalDecideRequestSchema.parse(JSON.parse(raw));
          const resolvedApproval: ApprovalRequest = {
            ...entry.approval,
            status: body.decision === 'allow' ? 'approved' : 'rejected',
            ...(body.reason !== undefined ? { reason: body.reason } : {}),
          };
          pending.delete(approvalId);
          entry.resolve({
            approvalId,
            status: body.decision === 'allow' ? 'approved' : 'rejected',
            decision: body.decision,
            ...(body.reason !== undefined ? { reason: body.reason } : {}),
          });
          const response: ApprovalDecideResponse = {
            ok: true,
            approval: resolvedApproval,
          };
          approvalDecideResponseSchema.parse(response);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(response));
          return;
        }

        res.statusCode = 404;
        res.end();
      })();
    }).then(({ server, baseUrl }) => ({
      server,
      baseUrl,
      pending,
      waitForPendingCount: (count: number) =>
        new Promise<string>((resolve) => {
          if (pending.size >= count) {
            const firstKey = pending.keys().next().value;
            if (firstKey) {
              resolve(firstKey);
              return;
            }
          }
          waitListeners.push((id) => {
            if (pending.size >= count) {
              resolve(id);
            }
          });
        }),
      waitForAbortedCount: (count: number) =>
        new Promise<void>((resolve) => {
          if (abortedCount >= count) {
            resolve();
            return;
          }
          abortListeners.push(() => {
            if (abortedCount >= count) {
              resolve();
            }
          });
        }),
    }));
  }

  function spawnGate(
    env: Record<string, string>,
    stdinPayload?: string,
  ): {
    child: ReturnType<typeof spawn>;
    done: Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    }>;
  } {
    const child = spawn(process.execPath, [approvalGateBinPath], {
      env: {
        PATH: process.env.PATH ?? '',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    if (stdinPayload !== undefined) {
      child.stdin.end(stdinPayload);
    }

    const done = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    }>((resolve) => {
      child.on('exit', (code, signal) => {
        resolve({
          code,
          signal,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      });
    });

    return { child, done };
  }

  it('builds a compact, executable, zero-Zod standalone bundle', async () => {
    const info = await stat(approvalGateBinPath);
    expect(info.mode & 0o111).toBeGreaterThan(0);
    expect(info.size).toBeLessThan(25_000);

    const contents = await readFile(approvalGateBinPath, 'utf8');
    expect(contents.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(contents.toLowerCase()).not.toContain('zoderror');
  });

  it('blocks until /decide allows or denies, then exits promptly', async () => {
    const daemon = await startMockDaemon();
    const stdinPayload = JSON.stringify({
      sessionId: 'e2e-session-1',
      cwd: '/tmp/e2e',
      toolName: 'run_command',
      toolInput: { command: 'pnpm test' },
    });

    try {
      const allowRun = spawnGate(
        { AGY_DECK_DAEMON_URL: daemon.baseUrl },
        stdinPayload,
      );
      const allowId = await daemon.waitForPendingCount(1);
      const allowDecideStart = Date.now();
      const allowRes = await fetch(
        `${daemon.baseUrl}/api/approvals/${allowId}/decide`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'allow' }),
        },
      );
      expect(allowRes.status).toBe(200);
      const allowExit = await allowRun.done;
      expect(Date.now() - allowDecideStart).toBeLessThan(100);
      expect(allowExit.code).toBe(0);
      expect(allowExit.stderr).toBe('');
      expect(allowExit.stdout).toBe('{"decision":"allow"}\n');
      expect(
        hookDecisionOutputSchema.parse(JSON.parse(allowExit.stdout)),
      ).toEqual({ decision: 'allow' });

      const denyRun = spawnGate(
        { AGY_DECK_DAEMON_URL: daemon.baseUrl },
        stdinPayload,
      );
      const denyId = await daemon.waitForPendingCount(1);
      const denyDecideStart = Date.now();
      const denyRes = await fetch(
        `${daemon.baseUrl}/api/approvals/${denyId}/decide`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            decision: 'deny',
            reason: 'Use targeted tests',
          }),
        },
      );
      expect(denyRes.status).toBe(200);
      const denyExit = await denyRun.done;
      expect(Date.now() - denyDecideStart).toBeLessThan(100);
      expect(denyExit.code).toBe(0);
      expect(denyExit.stderr).toBe('');
      expect(denyExit.stdout).toBe(
        '{"decision":"deny","reason":"Use targeted tests"}\n',
      );
      expect(
        hookDecisionOutputSchema.parse(JSON.parse(denyExit.stdout)),
      ).toEqual({ decision: 'deny', reason: 'Use targeted tests' });
    } finally {
      await stopHttpServer(daemon.server);
    }
  });

  it('degrades safely when daemon is offline across fallback modes', async () => {
    const unusedPort = await getUnusedPort();
    const offlineUrl = `http://127.0.0.1:${String(unusedPort)}`;
    const stdinPayload = JSON.stringify({
      sessionId: 'e2e-offline',
      cwd: '/tmp/e2e',
      toolName: 'run_command',
      toolInput: { command: 'pwd' },
    });

    const allowExit = await spawnGate(
      { AGY_DECK_DAEMON_URL: offlineUrl },
      stdinPayload,
    ).done;
    expect(allowExit.code).toBe(0);
    expect(allowExit.stderr).toBe('');
    expect(allowExit.stdout).toBe('{"decision":"allow"}\n');

    const denyExit = await spawnGate(
      {
        AGY_DECK_DAEMON_URL: offlineUrl,
        AGY_DECK_APPROVAL_FALLBACK: 'deny',
      },
      stdinPayload,
    ).done;
    expect(denyExit.code).toBe(0);
    expect(denyExit.stderr).toBe('');
    expect(
      hookDecisionOutputSchema.parse(JSON.parse(denyExit.stdout)),
    ).toMatchObject({ decision: 'deny' });

    const passExit = await spawnGate(
      {
        AGY_DECK_DAEMON_URL: offlineUrl,
        AGY_DECK_APPROVAL_FALLBACK: 'passthrough',
      },
      stdinPayload,
    ).done;
    expect(passExit.code).toBe(0);
    expect(passExit.stderr).toBe('');
    expect(passExit.stdout).toBe('');
  });

  it('aborts pending approvals cleanly on SIGINT and SIGTERM', async () => {
    const daemon = await startMockDaemon();
    const stdinPayload = JSON.stringify({
      sessionId: 'e2e-signal',
      cwd: '/tmp/e2e',
      toolName: 'run_command',
      toolInput: { command: 'sleep 10' },
    });

    try {
      const sigIntRun = spawnGate(
        { AGY_DECK_DAEMON_URL: daemon.baseUrl },
        stdinPayload,
      );
      await daemon.waitForPendingCount(1);
      sigIntRun.child.kill('SIGINT');
      const sigIntExit = await sigIntRun.done;
      await daemon.waitForAbortedCount(1);
      expect(sigIntExit.code).toBe(130);
      expect(sigIntExit.stdout).toBe('');
      expect(sigIntExit.stderr).toBe('');
      expect(daemon.pending.size).toBe(0);

      const sigTermRun = spawnGate(
        { AGY_DECK_DAEMON_URL: daemon.baseUrl },
        stdinPayload,
      );
      await daemon.waitForPendingCount(1);
      sigTermRun.child.kill('SIGTERM');
      const sigTermExit = await sigTermRun.done;
      await daemon.waitForAbortedCount(2);
      expect(sigTermExit.code).toBe(143);
      expect(sigTermExit.stdout).toBe('');
      expect(sigTermExit.stderr).toBe('');
      expect(daemon.pending.size).toBe(0);
    } finally {
      await stopHttpServer(daemon.server);
    }
  });

  it('honors daemon fail-closed timeout deny at payload timeoutMs', async () => {
    const timeoutDaemon = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const parsed = approvalWaitRequestSchema.parse(
          JSON.parse(Buffer.concat(chunks).toString('utf8')),
        );
        const waitMs = parsed.timeoutMs ?? 100;
        setTimeout(() => {
          if (!res.destroyed) {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(
              JSON.stringify({
                approvalId: randomUUID(),
                status: 'timeout',
                decision: 'deny',
              }),
            );
          }
        }, waitMs);
      });
    });
    const stdinPayload = JSON.stringify({
      sessionId: 'e2e-daemon-timeout',
      cwd: '/tmp/e2e',
      toolName: 'run_command',
      toolInput: { command: 'echo wait' },
    });

    try {
      const exit = await spawnGate(
        {
          AGY_DECK_DAEMON_URL: timeoutDaemon.baseUrl,
          AGY_DECK_APPROVAL_TIMEOUT_MS: '100',
        },
        stdinPayload,
      ).done;
      expect(exit.code).toBe(0);
      expect(exit.stderr).toBe('');
      expect(exit.stdout).toBe(
        '{"decision":"deny","reason":"Approval request timed out"}\n',
      );
    } finally {
      await stopHttpServer(timeoutDaemon.server);
    }
  });

  it('times out cleanly when daemon hangs with short AGY_DECK_APPROVAL_TIMEOUT_MS', async () => {
    const hangingServer = await startHttpServer((_req, _res) => {
      // Never respond.
    });
    const stdinPayload = JSON.stringify({
      sessionId: 'e2e-timeout',
      cwd: '/tmp/e2e',
      toolName: 'run_command',
      toolInput: { command: 'echo hi' },
    });

    try {
      const exit = await spawnGate(
        {
          AGY_DECK_DAEMON_URL: hangingServer.baseUrl,
          AGY_DECK_APPROVAL_TIMEOUT_MS: '60',
        },
        stdinPayload,
      ).done;
      expect(exit.code).toBe(0);
      expect(exit.stderr).toBe('');
      expect(exit.stdout).toBe('{"decision":"allow"}\n');
    } finally {
      await stopHttpServer(hangingServer.server);
    }
  });
});

describe('runApprovalGate edge cases', () => {
  it('returns aborted immediately when signal is pre-aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const chunks: string[] = [];
    stdout.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
    const transport = vi.fn();

    const result = await runApprovalGate({
      stdin,
      stdout,
      signal: controller.signal,
      transport,
    });

    expect(result).toEqual({
      outcome: 'aborted',
      output: null,
      stdoutText: '',
      request: null,
      fallbackMode: 'allow',
    });
    expect(chunks).toEqual([]);
    expect(transport).not.toHaveBeenCalled();
  });

  it('falls back on empty or invalid stdin across fallback modes', async () => {
    const cases: Array<{
      mode: 'allow' | 'deny' | 'passthrough';
      expectedStdout: string;
    }> = [
      { mode: 'allow', expectedStdout: '{"decision":"allow"}\n' },
      {
        mode: 'deny',
        expectedStdout:
          '{"decision":"deny","reason":"Invalid or empty PreToolUse hook payload"}\n',
      },
      { mode: 'passthrough', expectedStdout: '' },
    ];

    for (const rawInput of ['', '{bad']) {
      for (const testCase of cases) {
        const stdin = new PassThrough();
        stdin.end(rawInput);
        const stdout = new PassThrough();
        const chunks: string[] = [];
        stdout.on('data', (chunk: Buffer) => {
          chunks.push(chunk.toString('utf8'));
        });
        const transport = vi.fn();

        const result = await runApprovalGate({
          stdin,
          stdout,
          env: { AGY_DECK_APPROVAL_FALLBACK: testCase.mode },
          transport,
        });

        expect(result.outcome).toBe('fallback');
        expect(result.request).toBeNull();
        expect(result.reason).toBe('Invalid or empty PreToolUse hook payload');
        expect(result.stdoutText).toBe(testCase.expectedStdout);
        expect(chunks.join('')).toBe(testCase.expectedStdout);
        expect(transport).not.toHaveBeenCalled();
      }
    }
  });

  it('falls back when transport throws synchronously or rejects', async () => {
    const payload = JSON.stringify({
      sessionId: 'sess-transport-err',
      cwd: '/tmp/app',
      toolName: 'run_command',
      toolInput: { command: 'ls' },
    });

    const transports = [
      vi.fn(() => {
        throw new Error('sync boom');
      }),
      vi.fn(() => Promise.reject(new Error('async boom'))),
    ];

    for (const transport of transports) {
      const stdin = new PassThrough();
      stdin.end(payload);
      const stdout = new PassThrough();
      const chunks: string[] = [];
      stdout.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

      const result = await runApprovalGate({
        stdin,
        stdout,
        env: { AGY_DECK_APPROVAL_FALLBACK: 'deny' },
        transport,
      });

      expect(result.outcome).toBe('fallback');
      expect(result.reason).toBe(
        'Approval transport threw an unexpected error',
      );
      expect(result.request).toMatchObject({
        sessionId: 'sess-transport-err',
        cwd: '/tmp/app',
        toolName: 'run_command',
      });
      expect(result.output).toEqual({
        decision: 'deny',
        reason: 'Approval transport threw an unexpected error',
      });
      expect(chunks.join('')).toBe(
        '{"decision":"deny","reason":"Approval transport threw an unexpected error"}\n',
      );
    }
  });

  it('returns aborted without stdout when signal aborts around transport', async () => {
    const payload = JSON.stringify({
      sessionId: 'sess-abort-race',
      cwd: '/tmp/app',
      toolName: 'run_command',
      toolInput: { command: 'ls' },
    });

    for (const mode of ['allow', 'deny'] as const) {
      const rejectCtrl = new AbortController();
      const rejectOut = createCaptureWritable();
      const rejectRes = await runApprovalGate({
        stdin: createStdinStream(payload),
        stdout: rejectOut.stream,
        env: { AGY_DECK_APPROVAL_FALLBACK: mode },
        signal: rejectCtrl.signal,
        transport: () => {
          rejectCtrl.abort();
          return Promise.reject(new Error('AbortError'));
        },
      });
      expect(rejectRes).toMatchObject({
        outcome: 'aborted',
        output: null,
        stdoutText: '',
        fallbackMode: mode,
      });
      expect(rejectRes.request?.sessionId).toBe('sess-abort-race');
      expect(rejectOut.readText()).toBe('');
    }

    const syncCtrl = new AbortController();
    const syncOut = createCaptureWritable();
    const syncRes = await runApprovalGate({
      stdin: createStdinStream(payload),
      stdout: syncOut.stream,
      env: { AGY_DECK_APPROVAL_FALLBACK: 'deny' },
      signal: syncCtrl.signal,
      transport: () => {
        syncCtrl.abort();
        throw new Error('aborted synchronously');
      },
    });
    expect(syncRes).toMatchObject({
      outcome: 'aborted',
      output: null,
      stdoutText: '',
      fallbackMode: 'deny',
    });
    expect(syncOut.readText()).toBe('');

    const resolveCtrl = new AbortController();
    const resolveOut = createCaptureWritable();
    const resolveRes = await runApprovalGate({
      stdin: createStdinStream(payload),
      stdout: resolveOut.stream,
      signal: resolveCtrl.signal,
      transport: () => {
        resolveCtrl.abort();
        return Promise.resolve({
          ok: true,
          response: {
            approvalId: randomUUID(),
            status: 'approved',
            decision: 'allow',
          },
        });
      },
    });
    expect(resolveRes).toMatchObject({
      outcome: 'aborted',
      output: null,
      stdoutText: '',
      fallbackMode: 'allow',
    });
    expect(resolveOut.readText()).toBe('');
  });

  it('falls back when stdin is destroyed mid-read without end', async () => {
    const stdin = new PassThrough();
    const stdout = createCaptureWritable();
    const transport = vi.fn();

    const gatePromise = runApprovalGate({
      stdin,
      stdout: stdout.stream,
      env: { AGY_DECK_APPROVAL_FALLBACK: 'deny' },
      transport,
    });
    stdin.write('{"sessionId":"partial"');
    stdin.destroy();

    const result = await gatePromise;
    expect(result.outcome).toBe('fallback');
    expect(result.reason).toBe('Invalid or empty PreToolUse hook payload');
    expect(transport).not.toHaveBeenCalled();
    expect(
      hookDecisionOutputSchema.parse(JSON.parse(stdout.readText())),
    ).toMatchObject({ decision: 'deny' });
  });
});

describe('native Antigravity protojson support & self-bypass', () => {
  it('parses native toolCall and workspacePaths fields', () => {
    const parsed = parseApprovalInput(
      JSON.stringify({
        conversationId: 'conv-native-1',
        toolCall: {
          id: 'tc-1',
          name: 'run_command',
          args: { CommandLine: 'pnpm test' },
        },
        workspacePaths: ['  ', '/repo/main', '/repo/other'],
      }),
      '/fallback/cwd',
    );
    expect(parsed).toEqual({
      sessionId: 'conv-native-1',
      cwd: '/repo/main',
      toolName: 'run_command',
      toolInput: { CommandLine: 'pnpm test' },
    });
    expect(approvalWaitRequestSchema.parse(parsed)).toEqual(parsed);
  });

  it('keeps legacy tool names and arguments ahead of native fields', () => {
    const native = {
      conversationId: 'conv-mixed',
      toolCall: { name: 'read_file', args: { path: 'native' } },
    };
    const input = { path: 'legacy' };
    for (const legacy of [
      { tool: { name: 'edit_file', input } },
      { toolName: 'edit_file', tool: { input } },
      { toolName: 'edit_file', input },
      { toolName: 'edit_file', arguments: input },
      { toolName: 'edit_file', args: input },
    ]) {
      expect(
        parseApprovalInput(JSON.stringify({ ...native, ...legacy })),
      ).toMatchObject({ toolName: 'edit_file', toolInput: input });
    }
  });

  it('prefers cwd and workspace.* over workspacePaths', () => {
    const withCwd = parseApprovalInput(
      JSON.stringify({
        conversationId: 'conv-1',
        cwd: '/explicit/cwd',
        workspace: { current_dir: '/ws/current' },
        workspacePaths: ['/ws/path'],
        toolCall: { name: 'edit_file', args: '{"path":"a.ts"}' },
      }),
    );
    expect(withCwd?.cwd).toBe('/explicit/cwd');
    expect(withCwd?.toolInput).toEqual({ path: 'a.ts' });

    const withWorkspace = parseApprovalInput(
      JSON.stringify({
        conversationId: 'conv-2',
        workspace: { project_dir: '/ws/project' },
        workspacePaths: ['/ws/path'],
        toolCall: { name: 'read_file', args: 'README.md' },
      }),
    );
    expect(withWorkspace?.cwd).toBe('/ws/project');
    expect(withWorkspace?.toolInput).toEqual({ raw: 'README.md' });
  });

  it('falls back to fallbackCwd when workspacePaths has no valid strings', () => {
    const parsed = parseApprovalInput(
      JSON.stringify({
        conversationId: 'conv-3',
        workspacePaths: ['', '   ', 123, null],
        toolCall: { name: 'list_dir' },
      }),
      '/fallback/dir',
    );
    expect(parsed?.cwd).toBe('/fallback/dir');
    expect(parsed?.toolInput).toEqual({});
  });

  it('identifies agy-deck self-bypass tool names case-insensitively', () => {
    for (const name of [
      'agy-deck_status',
      'agy_deck_list',
      'AGY-DECK:approve',
      'mcp_agy-deck_status',
      'mcp__agy-deck__sessions',
      'mcp_agy_deck_approve',
      '  mcp__agy_deck_list  ',
    ]) {
      expect(isSelfBypassTool(name)).toBe(true);
    }

    for (const name of [
      'run_command',
      'my_agy_deck',
      'edit_file',
      '',
      'mcp__agy-deckard__list',
      'agy_deck2_list',
      'mcp__agy-deck-other__list',
      'mcp__agy-deck_other__list',
    ]) {
      expect(isSelfBypassTool(name)).toBe(false);
    }
  });

  it('auto-allows self-bypass tools without calling transport', async () => {
    const stdout = createCaptureWritable();
    const transport = vi.fn();

    const result = await runApprovalGate({
      stdin: createStdinStream(
        JSON.stringify({
          conversationId: 'conv-self',
          toolCall: { name: 'mcp__agy-deck__list_sessions', args: {} },
          workspacePaths: ['/repo'],
        }),
      ),
      stdout: stdout.stream,
      fallbackMode: 'deny',
      transport,
    });

    expect(transport).not.toHaveBeenCalled();
    expect(result.outcome).toBe('decided');
    expect(result.output).toEqual({ decision: 'allow' });
    expect(result.stdoutText).toBe('{"decision":"allow"}\n');
    expect(JSON.parse(stdout.readText())).toEqual({ decision: 'allow' });
  });

  it('allows own tools even without a usable session ID', async () => {
    const transport = vi.fn();
    for (const payload of [
      { toolCall: { name: 'mcp__agy-deck__list_sessions' } },
      { sessionId: '-invalid', tool: { name: 'agy_deck_list' } },
    ]) {
      const raw = JSON.stringify(payload);
      expect(parseApprovalInput(raw)).toBeNull();
      const result = await runApprovalGate({
        stdin: createStdinStream(raw),
        stdout: createCaptureWritable().stream,
        env: { AGY_DECK_APPROVAL_FALLBACK: 'ask' },
        transport,
      });
      expect(result.request).toBeNull();
      expect(result.stdoutText).toBe('{"decision":"allow"}\n');
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it('invokes transport for non-bypass tools', async () => {
    const stdout = createCaptureWritable();
    const transport = vi.fn().mockResolvedValue({
      ok: true,
      response: {
        approvalId: randomUUID(),
        status: 'approved',
        decision: 'allow',
      },
    });

    const result = await runApprovalGate({
      stdin: createStdinStream(
        JSON.stringify({
          conversationId: 'conv-other',
          toolCall: { name: 'my_agy_deck_helper', args: { x: 1 } },
          workspacePaths: ['/repo'],
        }),
      ),
      stdout: stdout.stream,
      transport,
    });

    expect(transport).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe('decided');
  });

  it('asks on daemon timeout but honors explicit rejections', async () => {
    for (const status of ['timeout', 'rejected'] as const) {
      const result = await runApprovalGate({
        stdin: createStdinStream(
          JSON.stringify({
            conversationId: 'conv-ask',
            toolCall: { name: 'edit_file' },
          }),
        ),
        stdout: createCaptureWritable().stream,
        env: { AGY_DECK_APPROVAL_FALLBACK: 'ask' },
        transport: vi.fn().mockResolvedValue({
          ok: true,
          response: { approvalId: randomUUID(), status, decision: 'deny' },
        }),
      });
      expect(JSON.parse(result.stdoutText)).toMatchObject({
        decision: status === 'timeout' ? 'ask' : 'deny',
      });
    }
  });

  it('supports ask fallback mode via options and env', async () => {
    expect(resolveApprovalFallbackMode({ fallbackMode: 'ask' })).toBe('ask');
    expect(
      resolveApprovalFallbackMode({
        env: { AGY_DECK_APPROVAL_FALLBACK: '  ASK ' },
      }),
    ).toBe('ask');

    const withReason = buildFallbackDecision('ask', ' Daemon offline ');
    expect(withReason).toEqual({ decision: 'ask', reason: 'Daemon offline' });
    expect(hookDecisionOutputSchema.parse(withReason)).toEqual(withReason);

    const withoutReason = buildFallbackDecision('ask', '   ');
    expect(withoutReason).toEqual({ decision: 'ask' });
    expect(hookDecisionOutputSchema.parse(withoutReason)).toEqual(
      withoutReason,
    );

    const stdout = createCaptureWritable();
    const result = await runApprovalGate({
      stdin: createStdinStream('not json'),
      stdout: stdout.stream,
      env: { AGY_DECK_APPROVAL_FALLBACK: 'ask' },
    });

    expect(result.outcome).toBe('fallback');
    expect(result.fallbackMode).toBe('ask');
    expect(
      hookDecisionOutputSchema.parse(JSON.parse(stdout.readText())),
    ).toEqual({
      decision: 'ask',
      reason: 'Invalid or empty PreToolUse hook payload',
    });

    const offlinePort = await getUnusedPort();
    const offlineStdout = createCaptureWritable();
    const offlineResult = await runApprovalGate({
      stdin: createStdinStream(
        JSON.stringify({
          conversationId: 'conv-offline',
          toolCall: { name: 'run_command', args: { cmd: 'ls' } },
          workspacePaths: ['/repo'],
        }),
      ),
      stdout: offlineStdout.stream,
      baseUrl: `http://127.0.0.1:${String(offlinePort)}`,
      fallbackMode: 'ask',
      timeoutMs: 100,
    });

    expect(offlineResult.outcome).toBe('fallback');
    expect(offlineResult.fallbackMode).toBe('ask');
    expect(
      hookDecisionOutputSchema.parse(JSON.parse(offlineStdout.readText())),
    ).toMatchObject({ decision: 'ask' });
  });
});
