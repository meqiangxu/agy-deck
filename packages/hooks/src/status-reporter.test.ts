import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  AGY_DECK_SESSION_ID_ENV,
  ingestStatusRequestSchema,
} from '@agy-deck/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  formatStatusLine,
  parseStatusInput,
  postStatusToDaemon,
  readStdin,
  resolveStatusEndpoint,
  resolveStatusTimeoutMs,
  runStatusReporter,
} from './status-reporter.js';

const execFileAsync = promisify(execFile);
const hooksPackageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const buildScriptPath = path.join(hooksPackageRoot, 'scripts', 'build.mjs');

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    body: string,
    res: http.ServerResponse,
  ) => void,
): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      handler(req, Buffer.concat(chunks).toString('utf8'), res);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP server address');
  }

  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

async function getClosedLocalhostUrl(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP server address');
  }
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  return `http://127.0.0.1:${String(address.port)}`;
}

async function runCliProcess(
  executablePath: string,
  input: string,
  envOverrides?: Record<string, string>,
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}> {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [executablePath], {
      env: { ...process.env, ...envOverrides },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        durationMs: performance.now() - start,
      });
    });

    child.stdin.end(input);
  });
}

describe('parseStatusInput', () => {
  it('parses camelCase IngestStatusRequest payloads', () => {
    const raw = JSON.stringify({
      id: 'sess-1',
      cwd: '/tmp/agy-deck',
      title: 'Fix hooks',
      repoRoot: '/tmp/agy-deck',
      branch: 'feat/hooks',
      isWorktree: true,
      status: 'running',
      currentAction: 'Running tests',
      contextUsagePct: 48.2,
      tokenCount: 12345,
      dirtyFiles: ['packages/hooks/src/status-reporter.ts'],
      parentSessionId: 'parent-0',
      updatedAt: 1_700_000_000_000,
    });

    const parsed = parseStatusInput(raw, '/tmp/fallback');
    expect(parsed.ingestPayload).not.toBeNull();
    const validated = ingestStatusRequestSchema.parse(parsed.ingestPayload);
    expect(validated).toEqual({
      id: 'sess-1',
      cwd: '/tmp/agy-deck',
      title: 'Fix hooks',
      repoRoot: '/tmp/agy-deck',
      branch: 'feat/hooks',
      isWorktree: true,
      status: 'running',
      currentAction: 'Running tests',
      contextUsagePct: 48.2,
      tokenCount: 12345,
      dirtyFiles: ['packages/hooks/src/status-reporter.ts'],
      parentSessionId: 'parent-0',
      updatedAt: 1_700_000_000_000,
    });
    expect(parsed.display).toEqual({
      projectName: 'agy-deck',
      branch: 'feat/hooks',
      status: 'running',
      contextUsagePct: 48.2,
      currentAction: 'Running tests',
    });
  });

  it('normalizes snake_case and nested Antigravity CLI payloads', () => {
    const raw = JSON.stringify({
      session_id: 'cli-42',
      workspace: {
        current_dir: '/tmp/repo/packages/hooks',
        project_dir: '/tmp/repo',
      },
      git: {
        branch: 'main',
        is_worktree: false,
        dirty_files: ['src/index.ts', '   ', ''],
      },
      status: 'blocked',
      current_action: 'Waiting for approval',
      context_window: {
        used_percentage: 63.5,
      },
      usage: {
        total_tokens: 9001,
      },
      model: {
        display_name: 'Gemini 2.5 Pro',
      },
      parent_session_id: 'root-1',
      updated_at: 1700000100,
    });

    const parsed = parseStatusInput(raw, '/tmp/fallback');
    expect(parsed.ingestPayload).not.toBeNull();
    const validated = ingestStatusRequestSchema.parse(parsed.ingestPayload);
    expect(validated).toEqual({
      id: 'cli-42',
      cwd: '/tmp/repo/packages/hooks',
      repoRoot: '/tmp/repo',
      branch: 'main',
      isWorktree: false,
      status: 'blocked',
      currentAction: 'Waiting for approval',
      contextUsagePct: 63.5,
      tokenCount: 9001,
      dirtyFiles: ['src/index.ts'],
      parentSessionId: 'root-1',
      updatedAt: 1_700_000_100_000,
    });
    expect(validated.title).toBeUndefined();
    expect(
      Object.prototype.hasOwnProperty.call(parsed.ingestPayload ?? {}, 'title'),
    ).toBe(false);
    expect(parsed.display.projectName).toBe('repo');
  });

  it('omits title unless a non-empty string is explicitly provided', () => {
    const omitted = parseStatusInput(
      JSON.stringify({
        id: 'sess-no-title',
        cwd: '/tmp/repo',
        model: { display_name: 'Gemini 2.5 Pro' },
      }),
    );
    expect(omitted.ingestPayload?.title).toBeUndefined();
    expect('title' in (omitted.ingestPayload ?? {})).toBe(false);

    for (const emptyTitle of ['', '   ', null, 123]) {
      const parsed = parseStatusInput(
        JSON.stringify({
          id: 'sess-empty-title',
          cwd: '/tmp/repo',
          title: emptyTitle,
          model: { display_name: 'Gemini 2.5 Pro' },
        }),
      );
      expect(parsed.ingestPayload?.title).toBeUndefined();
      expect('title' in (parsed.ingestPayload ?? {})).toBe(false);
    }

    const explicit = parseStatusInput(
      JSON.stringify({
        id: 'sess-explicit-title',
        cwd: '/tmp/repo',
        title: '  Fix auth bug  ',
        model: { display_name: 'Gemini 2.5 Pro' },
      }),
    );
    expect(explicit.ingestPayload?.title).toBe('Fix auth bug');
  });

  it('prefers git.root over workspace.project_dir for repoRoot', () => {
    const monorepo = parseStatusInput(
      JSON.stringify({
        id: 'sess-monorepo',
        workspace: {
          current_dir: '/tmp/monorepo/packages/hooks/src',
          project_dir: '/tmp/monorepo/packages/hooks',
        },
        git: {
          root: '/tmp/monorepo',
        },
      }),
    );
    expect(monorepo.ingestPayload?.repoRoot).toBe('/tmp/monorepo');
    expect(monorepo.display.projectName).toBe('monorepo');

    const fallbackToProjectDir = parseStatusInput(
      JSON.stringify({
        id: 'sess-no-git-root',
        workspace: {
          current_dir: '/tmp/workspace/sub',
          project_dir: '/tmp/workspace',
        },
        git: {
          root: '   ',
        },
      }),
    );
    expect(fallbackToProjectDir.ingestPayload?.repoRoot).toBe('/tmp/workspace');
    expect(fallbackToProjectDir.display.projectName).toBe('workspace');

    const explicitPrecedence = parseStatusInput(
      JSON.stringify({
        id: 'sess-explicit-root',
        repo_root: '/tmp/explicit-root',
        workspace: {
          project_dir: '/tmp/workspace',
        },
        git: {
          root: '/tmp/git-root',
        },
      }),
    );
    expect(explicitPrecedence.ingestPayload?.repoRoot).toBe(
      '/tmp/explicit-root',
    );

    const camelCasePrecedence = parseStatusInput(
      JSON.stringify({
        id: 'sess-camel-root',
        repoRoot: '/tmp/camel-root',
        repo_root: '/tmp/snake-root',
        workspace: {
          project_dir: '/tmp/workspace',
        },
        git: {
          root: '/tmp/git-root',
        },
      }),
    );
    expect(camelCasePrecedence.ingestPayload?.repoRoot).toBe('/tmp/camel-root');
  });

  it('computes contextUsagePct from token ratio when percentage is absent', () => {
    const raw = JSON.stringify({
      conversation_id: 'conv-7',
      cwd: '/tmp/demo',
      context_window: {
        total_input_tokens: 50_000,
        context_window_size: 200_000,
      },
    });

    const parsed = parseStatusInput(raw);
    expect(parsed.ingestPayload?.contextUsagePct).toBe(25);
  });

  it('normalizes seconds-unit updatedAt and preserves ms and zero', () => {
    const secondsParsed = parseStatusInput(
      JSON.stringify({
        id: 'sess-sec',
        cwd: '/tmp/demo',
        updatedAt: 1_700_000_000,
      }),
    );
    expect(secondsParsed.ingestPayload?.updatedAt).toBe(1_700_000_000_000);

    const msParsed = parseStatusInput(
      JSON.stringify({
        id: 'sess-ms',
        cwd: '/tmp/demo',
        updated_at: 1_700_000_000_123,
      }),
    );
    expect(msParsed.ingestPayload?.updatedAt).toBe(1_700_000_000_123);

    const zeroParsed = parseStatusInput(
      JSON.stringify({
        id: 'sess-zero',
        cwd: '/tmp/demo',
        updatedAt: 0,
      }),
    );
    expect(zeroParsed.ingestPayload?.updatedAt).toBe(0);
  });

  it('clamps out-of-range fields and omits invalid status/numbers', () => {
    const raw = JSON.stringify({
      id: 'sess-clamp',
      cwd: '/tmp/demo',
      status: 'unknown-status',
      contextUsagePct: 145,
      tokenCount: -5,
      updatedAt: 12.5,
    });

    const parsed = parseStatusInput(raw);
    const validated = ingestStatusRequestSchema.parse(parsed.ingestPayload);
    expect(validated.contextUsagePct).toBe(100);
    expect(validated.status).toBeUndefined();
    expect(validated.tokenCount).toBeUndefined();
    expect(validated.updatedAt).toBeUndefined();
  });

  it('returns null ingestPayload for empty, invalid, or ID-less input', () => {
    expect(parseStatusInput('', '/tmp/demo').ingestPayload).toBeNull();
    expect(parseStatusInput('{bad json', '/tmp/demo').ingestPayload).toBeNull();
    expect(parseStatusInput('[1, 2]', '/tmp/demo').ingestPayload).toBeNull();
    const noId = parseStatusInput(
      JSON.stringify({ cwd: '/tmp/demo', branch: 'feat/x' }),
    );
    expect(noId.ingestPayload).toBeNull();
    expect(noId.display.branch).toBe('feat/x');
  });

  it('prefers valid AGY_DECK_SESSION_ID over stdin IDs and falls back when invalid', () => {
    const withEnv = parseStatusInput(
      JSON.stringify({ id: 'stdin-id', cwd: '/tmp/demo' }),
      '/tmp/demo',
      { [AGY_DECK_SESSION_ID_ENV]: '  daemon-sess-1  ' },
    );
    expect(withEnv.ingestPayload?.id).toBe('daemon-sess-1');

    const suppliedWhenMissing = parseStatusInput(
      JSON.stringify({ cwd: '/tmp/demo', status: 'running' }),
      '/tmp/demo',
      { [AGY_DECK_SESSION_ID_ENV]: 'daemon-sess-2' },
    );
    expect(suppliedWhenMissing.ingestPayload?.id).toBe('daemon-sess-2');

    const invalidEnvFallback = parseStatusInput(
      JSON.stringify({ session_id: 'stdin-sess', cwd: '/tmp/demo' }),
      '/tmp/demo',
      { [AGY_DECK_SESSION_ID_ENV]: '-evil' },
    );
    expect(invalidEnvFallback.ingestPayload?.id).toBe('stdin-sess');

    const invalidStdin = parseStatusInput(
      JSON.stringify({ id: '-bad-id', cwd: '/tmp/demo' }),
      '/tmp/demo',
      {},
    );
    expect(invalidStdin.ingestPayload).toBeNull();

    const emptyStdinWithEnv = parseStatusInput('', '/tmp/demo', {
      [AGY_DECK_SESSION_ID_ENV]: 'daemon-sess-3',
    });
    expect(emptyStdinWithEnv.ingestPayload).toBeNull();
  });

  it('forwards env.AGY_DECK_SESSION_ID in runStatusReporter', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const transport = vi.fn().mockResolvedValue(true);

    const runPromise = runStatusReporter({
      stdin,
      stdout,
      cwd: '/tmp/demo',
      env: { [AGY_DECK_SESSION_ID_ENV]: 'runner-sess-1' },
      transport,
    });
    stdin.end(JSON.stringify({ id: 'stdin-other', cwd: '/tmp/demo' }));
    const res = await runPromise;

    expect(res.posted).toBe(true);
    expect(transport).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'runner-sess-1' }),
      expect.any(Object),
    );
  });
});

describe('formatStatusLine', () => {
  it('formats full, minimal, and sanitized single-line summaries', () => {
    expect(
      formatStatusLine({
        projectName: 'agy-deck',
        branch: 'feat/auth',
        status: 'running',
        contextUsagePct: 48.4,
        currentAction: 'Running tests',
      }),
    ).toBe('agy-deck (feat/auth) | running | ctx 48% | Running tests');

    expect(formatStatusLine({ projectName: 'agy-deck' })).toBe('agy-deck');

    const dirty = formatStatusLine({
      projectName: '\u001b[31magy\n-deck\u001b[0m',
      branch: 'main\r\ninject',
      currentAction: 'Edit\tfile\u0007now',
    });
    expect(dirty).toBe('agy -deck (main inject) | Edit file now');
    expect(dirty).not.toMatch(/[\r\n]/);
    expect(dirty.includes('\u001b')).toBe(false);
  });

  it('truncates overly long fields', () => {
    const line = formatStatusLine({
      projectName: 'a'.repeat(50),
      branch: 'b'.repeat(50),
      currentAction: 'c'.repeat(80),
    });
    expect(line).toContain(`${'a'.repeat(29)}...`);
    expect(line).toContain(`(${'b'.repeat(29)}...)`);
    expect(line).toContain(`${'c'.repeat(45)}...`);
  });
});

describe('resolveStatusEndpoint & resolveStatusTimeoutMs', () => {
  it('resolves defaults, env overrides, and malformed env fallbacks', () => {
    expect(resolveStatusEndpoint({ env: {} })).toBe(
      'http://127.0.0.1:4099/api/ingest/status',
    );
    expect(
      resolveStatusEndpoint({
        env: { AGY_DECK_DAEMON_URL: 'http://127.0.0.1:4200' },
      }),
    ).toBe('http://127.0.0.1:4200/api/ingest/status');
    expect(
      resolveStatusEndpoint({
        env: { AGY_DECK_HOST: 'localhost', AGY_DECK_PORT: '4300' },
      }),
    ).toBe('http://localhost:4300/api/ingest/status');
    expect(
      resolveStatusEndpoint({
        env: { AGY_DECK_DAEMON_URL: 'ftp://invalid.example' },
      }),
    ).toBe('http://127.0.0.1:4099/api/ingest/status');

    expect(resolveStatusTimeoutMs({ env: {} })).toBe(200);
    expect(
      resolveStatusTimeoutMs({ env: { AGY_DECK_STATUS_TIMEOUT_MS: '120' } }),
    ).toBe(120);
    expect(
      resolveStatusTimeoutMs({ env: { AGY_DECK_STATUS_TIMEOUT_MS: '-5' } }),
    ).toBe(200);
  });
});

describe('readStdin', () => {
  it('returns empty string for TTYs, oversized streams, and stream errors', async () => {
    const ttyStream = new PassThrough() as PassThrough & { isTTY?: boolean };
    ttyStream.isTTY = true;
    await expect(readStdin(ttyStream)).resolves.toBe('');

    const largeStream = new PassThrough();
    const largePromise = readStdin(largeStream, 10);
    largeStream.write('01234567890');
    largeStream.end();
    await expect(largePromise).resolves.toBe('');

    const errorStream = new PassThrough();
    const errPromise = readStdin(errorStream);
    errorStream.emit('error', new Error('boom'));
    await expect(errPromise).resolves.toBe('');
  });

  it('pauses and unrefs oversized streams without waiting for end', async () => {
    const stream = new PassThrough() as PassThrough & {
      unref?: () => void;
    };
    const unrefSpy = vi.fn();
    stream.unref = unrefSpy;

    const resultPromise = readStdin(stream, 10);
    stream.write('01234567890');

    await expect(resultPromise).resolves.toBe('');
    expect(stream.isPaused()).toBe(true);
    expect(unrefSpy).toHaveBeenCalledTimes(1);
  });

  it('unrefs and returns empty on mid-read abort signal', async () => {
    const controller = new AbortController();
    const stream = new PassThrough() as PassThrough & {
      unref?: () => void;
    };
    const unrefSpy = vi.fn();
    stream.unref = unrefSpy;

    const resultPromise = readStdin(stream, 100, controller.signal);
    stream.write('partial');
    controller.abort();

    await expect(resultPromise).resolves.toBe('');
    expect(unrefSpy).toHaveBeenCalledTimes(1);
  });

  it('returns empty immediately for maxBytes <= 0 and pre-aborted signal', async () => {
    const stream = new PassThrough();
    await expect(readStdin(stream, 0)).resolves.toBe('');
    await expect(readStdin(stream, -1)).resolves.toBe('');

    const controller = new AbortController();
    controller.abort();
    await expect(readStdin(stream, 100, controller.signal)).resolves.toBe('');
  });

  it('resolves immediately for already destroyed or ended streams', async () => {
    const preDestroyed = new PassThrough();
    preDestroyed.destroy();
    await expect(readStdin(preDestroyed)).resolves.toBe('');

    const alreadyEnded = new PassThrough({ autoDestroy: false });
    alreadyEnded.end('{"first":true}');
    await expect(readStdin(alreadyEnded)).resolves.toBe('{"first":true}');
    expect(alreadyEnded.readableEnded).toBe(true);
    await expect(readStdin(alreadyEnded)).resolves.toBe('');
  });

  it('resolves empty and removes listeners when destroyed mid-read', async () => {
    const emptyStream = new PassThrough();
    const emptyPromise = readStdin(emptyStream);
    emptyStream.destroy();
    await expect(emptyPromise).resolves.toBe('');
    expect(emptyStream.listenerCount('data')).toBe(0);
    expect(emptyStream.listenerCount('end')).toBe(0);
    expect(emptyStream.listenerCount('error')).toBe(0);
    expect(emptyStream.listenerCount('close')).toBe(0);

    const partialStream = new PassThrough();
    const partialPromise = readStdin(partialStream);
    partialStream.write('partial');
    partialStream.destroy();
    await expect(partialPromise).resolves.toBe('');
    expect(partialStream.listenerCount('data')).toBe(0);
    expect(partialStream.listenerCount('end')).toBe(0);
    expect(partialStream.listenerCount('error')).toBe(0);
    expect(partialStream.listenerCount('close')).toBe(0);

    const erroredStream = new PassThrough();
    const erroredPromise = readStdin(erroredStream);
    erroredStream.destroy(new Error('boom'));
    await expect(erroredPromise).resolves.toBe('');
    expect(erroredStream.listenerCount('close')).toBe(0);
  });

  it('reads complete data when end is followed by close', async () => {
    const stream = new PassThrough();
    const resultPromise = readStdin(stream);
    stream.end('{"ok":true}');
    await expect(resultPromise).resolves.toBe('{"ok":true}');
  });
});

describe('runStatusReporter integration', () => {
  it('posts valid payload to live server and completes under 30ms', async () => {
    let receivedPath = '';
    let receivedContentType = '';
    let receivedBody = '';

    const server = await startMockServer((req, body, res) => {
      receivedPath = req.url ?? '';
      receivedContentType = req.headers['content-type'] ?? '';
      receivedBody = body;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    try {
      const stdin = new PassThrough();
      const stdoutChunks: Buffer[] = [];
      const stdout = new PassThrough();
      stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));

      const start = performance.now();
      const promise = runStatusReporter({
        stdin,
        stdout,
        baseUrl: server.baseUrl,
      });
      stdin.end(
        JSON.stringify({
          id: 'live-1',
          cwd: '/tmp/agy-deck',
          branch: 'feat/status',
          status: 'running',
          contextUsagePct: 33,
          currentAction: 'Testing',
        }),
      );

      const result = await promise;
      const elapsedMs = performance.now() - start;

      expect(result.posted).toBe(true);
      expect(elapsedMs).toBeLessThan(30);
      expect(receivedPath).toBe('/api/ingest/status');
      expect(receivedContentType).toBe('application/json');
      expect(ingestStatusRequestSchema.parse(JSON.parse(receivedBody)).id).toBe(
        'live-1',
      );
      expect(Buffer.concat(stdoutChunks).toString('utf8')).toBe(
        'agy-deck (feat/status) | running | ctx 33% | Testing\n',
      );
    } finally {
      await server.close();
    }
  });

  it('handles offline daemon, non-2xx responses, and timeouts silently', async () => {
    const offlineUrl = await getClosedLocalhostUrl();
    const offlineStdin = new PassThrough();
    const offlineStdout = new PassThrough();
    const offlineChunks: Buffer[] = [];
    offlineStdout.on('data', (c: Buffer) => offlineChunks.push(c));

    const startOffline = performance.now();
    const offlinePromise = runStatusReporter({
      stdin: offlineStdin,
      stdout: offlineStdout,
      baseUrl: offlineUrl,
    });
    offlineStdin.end(JSON.stringify({ id: 'off-1', cwd: '/tmp/agy-deck' }));
    const offlineResult = await offlinePromise;
    expect(offlineResult.posted).toBe(false);
    expect(performance.now() - startOffline).toBeLessThan(30);
    expect(Buffer.concat(offlineChunks).toString('utf8')).toBe('agy-deck\n');

    const errorServer = await startMockServer((_req, _body, res) => {
      res.writeHead(500);
      res.end('fail');
    });
    try {
      const errStdin = new PassThrough();
      const errPromise = runStatusReporter({
        stdin: errStdin,
        stdout: new PassThrough(),
        baseUrl: errorServer.baseUrl,
      });
      errStdin.end(JSON.stringify({ id: 'err-1', cwd: '/tmp/agy-deck' }));
      expect((await errPromise).posted).toBe(false);
    } finally {
      await errorServer.close();
    }

    const openSockets = new Set<Socket>();
    const tarpit = http.createServer((_req, _res) => {
      // Intentionally hang without responding.
    });
    tarpit.on('connection', (socket) => {
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
    });
    await new Promise<void>((resolve) => {
      tarpit.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });
    const addr = tarpit.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Expected TCP address');
    }
    try {
      const hangStdin = new PassThrough();
      const startHang = performance.now();
      const hangPromise = runStatusReporter({
        stdin: hangStdin,
        stdout: new PassThrough(),
        baseUrl: `http://127.0.0.1:${String(addr.port)}`,
        timeoutMs: 40,
      });
      hangStdin.end(JSON.stringify({ id: 'hang-1', cwd: '/tmp/agy-deck' }));
      const hangResult = await hangPromise;
      expect(hangResult.posted).toBe(false);
      expect(performance.now() - startHang).toBeLessThan(200);
    } finally {
      for (const socket of openSockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        tarpit.close(() => {
          resolve();
        });
      });
    }
  });
});

describe('bundled status-reporter CLI E2E', () => {
  let tempDir = '';
  let binPath = '';

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'agy-hooks-status-e2e-'));
    await execFileAsync(process.execPath, [
      buildScriptPath,
      '--out-dir',
      tempDir,
    ]);
    binPath = path.join(tempDir, 'status-reporter.js');
  });

  afterAll(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('produces a small, executable, zero-zod standalone bundle', async () => {
    const content = await readFile(binPath, 'utf8');
    expect(content.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(content.length).toBeLessThan(25_000);
    expect(content.toLowerCase()).not.toContain('zoderror');

    const fileStats = await stat(binPath);
    expect((fileStats.mode & 0o111) !== 0).toBe(true);
  });

  it('posts to live daemon, handles offline daemon, and respects 200ms timeout', async () => {
    let receivedId = '';
    const server = await startMockServer((_req, body, res) => {
      receivedId = (JSON.parse(body) as { id: string }).id;
      res.writeHead(200);
      res.end('ok');
    });

    try {
      const liveRes = await runCliProcess(
        binPath,
        JSON.stringify({
          id: 'e2e-1',
          cwd: '/tmp/agy-deck',
          branch: 'main',
          contextUsagePct: 12,
        }),
        { AGY_DECK_DAEMON_URL: server.baseUrl },
      );
      expect(liveRes.code).toBe(0);
      expect(liveRes.stderr).toBe('');
      expect(liveRes.stdout).toBe('agy-deck (main) | ctx 12%\n');
      expect(receivedId).toBe('e2e-1');
    } finally {
      await server.close();
    }

    const offlineUrl = await getClosedLocalhostUrl();
    const offlineRes = await runCliProcess(
      binPath,
      JSON.stringify({ id: 'e2e-2', cwd: '/tmp/agy-deck' }),
      { AGY_DECK_DAEMON_URL: offlineUrl },
    );
    expect(offlineRes.code).toBe(0);
    expect(offlineRes.stderr).toBe('');
    expect(offlineRes.stdout).toBe('agy-deck\n');

    const openSockets = new Set<Socket>();
    const slowServer = http.createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200);
        res.end('late');
      }, 3000);
    });
    slowServer.on('connection', (socket) => {
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
    });
    await new Promise<void>((resolve) => {
      slowServer.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });
    const addr = slowServer.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Expected TCP address');
    }
    try {
      const slowRes = await runCliProcess(
        binPath,
        JSON.stringify({ id: 'e2e-3', cwd: '/tmp/agy-deck' }),
        { AGY_DECK_DAEMON_URL: `http://127.0.0.1:${String(addr.port)}` },
      );
      expect(slowRes.code).toBe(0);
      expect(slowRes.stderr).toBe('');
      expect(slowRes.stdout).toBe('agy-deck\n');
      expect(slowRes.durationMs).toBeLessThan(1500);
    } finally {
      for (const socket of openSockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        slowServer.close(() => {
          resolve();
        });
      });
    }
  });
});

describe('Issue #24 hook edge cases', () => {
  it('postStatusToDaemon returns false for invalid URLs and protocols', async () => {
    const payload = { id: 'edge-1', cwd: '/tmp/agy-deck' };

    expect(
      await postStatusToDaemon(payload, { endpoint: 'not-a-valid-url' }),
    ).toBe(false);
    expect(
      await postStatusToDaemon(payload, {
        endpoint: 'ftp://127.0.0.1:4099/api/ingest/status',
      }),
    ).toBe(false);

    const closedUrl = await getClosedLocalhostUrl();
    const httpsEndpoint = closedUrl.replace('http://', 'https://');
    expect(
      await postStatusToDaemon(payload, {
        endpoint: `${httpsEndpoint}/api/ingest/status`,
        timeoutMs: 200,
      }),
    ).toBe(false);
  });

  it('runStatusReporter stays fail-open when stdout.write throws', async () => {
    const stdin = new PassThrough();
    stdin.end(JSON.stringify({ id: 'epipe-1', cwd: '/tmp/agy-deck' }));

    const stdout = new PassThrough();
    stdout.write = (() => {
      throw new Error('EPIPE');
    }) as typeof stdout.write;

    let transported = false;
    const result = await runStatusReporter({
      stdin,
      stdout,
      transport: () => {
        transported = true;
        return Promise.resolve(true);
      },
    });

    expect(transported).toBe(true);
    expect(result.posted).toBe(true);
    expect(result.statusLine).toBe('agy-deck');
    expect(result.parsed.ingestPayload?.id).toBe('epipe-1');
  });

  it('formatStatusLine handles non-finite pct, OSC sequences, and empty fields', () => {
    for (const pct of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      const line = formatStatusLine({
        projectName: 'agy-deck',
        contextUsagePct: pct,
      });
      expect(line).toBe('agy-deck');
    }

    const oscLine = formatStatusLine({
      projectName: '\u001b]0;title\u0007agy-deck',
      branch: '\u001b]8;;https://example.com\u001b\\main\u001b]8;;\u001b\\',
      currentAction: '\u001b]0;hidden\u0007',
    });
    expect(oscLine).toBe('agy-deck (main)');

    const emptyAfterStrip = formatStatusLine({
      projectName: '\u001b[31m\u001b[0m',
      branch: '\u001b[32m\u001b[0m',
      currentAction: '\u0000\u0007',
    });
    expect(emptyAfterStrip).toBe('agy-deck');
  });

  it('readStdin returns empty for maxBytes <= 0 and joins UTF-8 strings', async () => {
    const zeroStream = new PassThrough();
    zeroStream.end('hello');
    expect(await readStdin(zeroStream, 0)).toBe('');
    expect(await readStdin(zeroStream, -5)).toBe('');

    const utf8Stream = new PassThrough();
    utf8Stream.write('héllo ', 'utf8');
    utf8Stream.end('wörld 🚀', 'utf8');
    expect(await readStdin(utf8Stream)).toBe('héllo wörld 🚀');
  });
});
