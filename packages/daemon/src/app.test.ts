import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  apiErrorResponseSchema,
  approvalWaitResponseSchema,
  createSessionResponseSchema,
  getApprovalDecidePath,
  getSessionArchivePath,
  getSessionDiffPath,
  getSessionHandoffPath,
  getSessionReplyPath,
  sessionDiffResponseSchema,
  sessionHandoffResponseSchema,
  sessionReplyResponseSchema,
} from '@agy-deck/shared';
import { AgyExecutor, AgyExecutorError } from './agy-executor.js';
import { type CreateAppOptions, createApp } from './app.js';
import { ApprovalAbortedError, ApprovalQueue } from './approval-queue.js';
import { DaemonDatabase } from './db.js';
import { GitDiffError, GitDiffExecutor } from './git-diff.js';
import {
  SessionLaunchError,
  type SessionLauncher,
} from './session-launcher.js';
import { DaemonStore } from './store.js';

const openDbs: DaemonDatabase[] = [];

function createTestApp(options?: CreateAppOptions): {
  app: ReturnType<typeof createApp>;
  store: DaemonStore;
  approvalQueue: ApprovalQueue;
} {
  const db = new DaemonDatabase(':memory:');
  openDbs.push(db);
  const store = new DaemonStore({ db, now: () => 1_000 });
  const approvalQueue = new ApprovalQueue({ store });
  const app = createApp(store, approvalQueue, options);
  return { app, store, approvalQueue };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of openDbs.splice(0)) {
    db.close();
  }
});

describe('createApp', () => {
  it('returns 200 on GET /health', async () => {
    const { app } = createTestApp();
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('returns 404 ApiErrorResponse on unknown routes', async () => {
    const { app } = createTestApp();
    const res = await app.request('/api/does-not-exist');
    expect(res.status).toBe(404);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.code).toBe('NOT_FOUND');
  });

  it('returns 500 ApiErrorResponse when a handler throws', async () => {
    const { app, store } = createTestApp();
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    vi.spyOn(store, 'getSnapshot').mockImplementation(() => {
      throw new Error('boom');
    });

    const res = await app.request('/api/sessions');
    expect(res.status).toBe(500);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(errorSpy).toHaveBeenCalledWith(
      '[daemon] Unhandled HTTP error:',
      expect.any(Error),
    );
  });

  it('handles CORS preflight for loopback and non-loopback origins', async () => {
    const { app } = createTestApp();
    const loopbackOrigins = [
      'http://127.0.0.1:5173',
      'http://localhost:3000',
      'http://[::1]:5173',
    ];

    for (const origin of loopbackOrigins) {
      const res = await app.request('/api/sessions', {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'POST',
        },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
      const allowMethods =
        res.headers.get('access-control-allow-methods') ?? '';
      expect(allowMethods).toContain('GET');
      expect(allowMethods).toContain('POST');
      expect(allowMethods).toContain('OPTIONS');
    }

    const blocked = await app.request('/api/sessions', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://evil.com',
        'access-control-request-method': 'GET',
      },
    });
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get('access-control-allow-origin')).toBeNull();
    const body = apiErrorResponseSchema.parse(await blocked.json());
    expect(body.code).toBe('FORBIDDEN');
  });

  it('rejects whitespace-only session ID on POST /api/sessions/:id/archive', async () => {
    const { app } = createTestApp();
    const res = await app.request('/api/sessions/%20%20/archive', {
      method: 'POST',
    });
    expect(res.status).toBe(400);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.code).toBe('VALIDATION_ERROR');
  });

  it('validates POST /api/approvals/wait boundary errors', async () => {
    const { app, approvalQueue } = createTestApp();

    const invalidJson = await app.request(API_ROUTES.approvalsWait, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    });
    expect(invalidJson.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await invalidJson.json()).code).toBe(
      'INVALID_JSON',
    );

    const invalidPayload = await app.request(API_ROUTES.approvalsWait, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: '   ', cwd: '', toolName: '' }),
    });
    expect(invalidPayload.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await invalidPayload.json()).code).toBe(
      'VALIDATION_ERROR',
    );

    const forbiddenOrigin = await app.request(API_ROUTES.approvalsWait, {
      method: 'POST',
      headers: {
        origin: 'https://evil.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: 'sess-1',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: {},
      }),
    });
    expect(forbiddenOrigin.status).toBe(403);
    expect(
      apiErrorResponseSchema.parse(await forbiddenOrigin.json()).code,
    ).toBe('FORBIDDEN');

    approvalQueue.shutdown();
    const closedRes = await app.request(API_ROUTES.approvalsWait, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-1',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: {},
      }),
    });
    expect(closedRes.status).toBe(503);
    expect(apiErrorResponseSchema.parse(await closedRes.json()).code).toBe(
      'SERVICE_UNAVAILABLE',
    );
  });

  it('validates POST /api/approvals/:id/decide boundary errors', async () => {
    const { app, store, approvalQueue } = createTestApp();
    const validUuid = '11111111-1111-4111-8111-111111111111';

    const badId = await app.request('/api/approvals/not-a-uuid/decide', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'allow' }),
    });
    expect(badId.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await badId.json()).code).toBe(
      'VALIDATION_ERROR',
    );

    const badJson = await app.request(getApprovalDecidePath(validUuid), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not-json',
    });
    expect(badJson.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await badJson.json()).code).toBe(
      'INVALID_JSON',
    );

    const badBody = await app.request(getApprovalDecidePath(validUuid), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'maybe' }),
    });
    expect(badBody.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await badBody.json()).code).toBe(
      'VALIDATION_ERROR',
    );

    const missing = await app.request(getApprovalDecidePath(validUuid), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'allow' }),
    });
    expect(missing.status).toBe(404);
    expect(apiErrorResponseSchema.parse(await missing.json()).code).toBe(
      'NOT_FOUND',
    );

    const waitPromise = approvalQueue.waitForApproval({
      sessionId: 'sess-1',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: {},
    });
    const createdId = store.getSnapshot().approvals[0]?.id;
    expect(createdId).toBeDefined();
    if (!createdId) {
      return;
    }

    const firstDecide = await app.request(getApprovalDecidePath(createdId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'allow' }),
    });
    expect(firstDecide.status).toBe(200);
    await waitPromise;

    const duplicate = await app.request(getApprovalDecidePath(createdId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    });
    expect(duplicate.status).toBe(409);
    expect(apiErrorResponseSchema.parse(await duplicate.json()).code).toBe(
      'CONFLICT',
    );
  });

  it('returns 408 and 500 on POST /api/approvals/wait error paths', async () => {
    const { app, approvalQueue } = createTestApp();
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const requestBody = JSON.stringify({
      sessionId: 'sess-1',
      cwd: '/workspace/app',
      toolName: 'run_command',
      toolInput: {},
    });

    vi.spyOn(approvalQueue, 'waitForApproval').mockRejectedValueOnce(
      new ApprovalAbortedError('Client aborted'),
    );
    const abortedRes = await app.request(API_ROUTES.approvalsWait, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: requestBody,
    });
    expect(abortedRes.status).toBe(408);
    const abortedBody = apiErrorResponseSchema.parse(await abortedRes.json());
    expect(abortedBody).toEqual({
      code: 'REQUEST_ABORTED',
      error: 'Client aborted',
    });

    vi.spyOn(approvalQueue, 'waitForApproval').mockRejectedValueOnce(
      new Error('unexpected failure'),
    );
    const errorRes = await app.request(API_ROUTES.approvalsWait, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: requestBody,
    });
    expect(errorRes.status).toBe(500);
    const errorBody = apiErrorResponseSchema.parse(await errorRes.json());
    expect(errorBody.code).toBe('INTERNAL_ERROR');
    expect(errorSpy).toHaveBeenCalledWith(
      '[daemon] Unhandled HTTP error:',
      expect.any(Error),
    );
  });

  it('validates and handles POST /api/sessions', async () => {
    const launchSession = vi.fn<SessionLauncher>((params) =>
      Promise.resolve({
        sessionId: 'sess-new-1',
        cwd: params.cwd,
        title: params.title ?? 'Derived Title',
        pid: 1234,
      }),
    );
    const { app, store } = createTestApp({ launchSession });

    const invalidJsonRes = await app.request(API_ROUTES.sessions, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid',
    });
    expect(invalidJsonRes.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await invalidJsonRes.json()).code).toBe(
      'INVALID_JSON',
    );

    const invalidPayloadRes = await app.request(API_ROUTES.sessions, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: '   ', prompt: '' }),
    });
    expect(invalidPayloadRes.status).toBe(400);
    expect(
      apiErrorResponseSchema.parse(await invalidPayloadRes.json()).code,
    ).toBe('VALIDATION_ERROR');

    launchSession.mockRejectedValueOnce(
      new SessionLaunchError('Bad cwd', 'INVALID_CWD', 400),
    );
    const invalidCwdRes = await app.request(API_ROUTES.sessions, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: '/missing', prompt: 'hello' }),
    });
    expect(invalidCwdRes.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await invalidCwdRes.json()).code).toBe(
      'INVALID_CWD',
    );

    launchSession.mockRejectedValueOnce(
      new SessionLaunchError('agy missing', 'LAUNCH_FAILED', 503),
    );
    const launchErrRes = await app.request(API_ROUTES.sessions, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: '/workspace/app', prompt: 'hello' }),
    });
    expect(launchErrRes.status).toBe(503);
    expect(apiErrorResponseSchema.parse(await launchErrRes.json()).code).toBe(
      'LAUNCH_FAILED',
    );

    const okRes = await app.request(API_ROUTES.sessions, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        cwd: '/workspace/app',
        prompt: 'Implement feature X',
        title: 'Feature X',
      }),
    });
    expect(okRes.status).toBe(201);
    const okBody = createSessionResponseSchema.parse(await okRes.json());
    expect(okBody.session).toMatchObject({
      id: 'sess-new-1',
      cwd: '/workspace/app',
      title: 'Feature X',
      status: 'running',
      currentAction: 'Starting session...',
    });
    expect(
      store.getSnapshot().sessions.some((s) => s.id === 'sess-new-1'),
    ).toBe(true);
  });

  it('handles GET /api/sessions/:id/diff validation, 404, 200, and executor errors', async () => {
    const db = new DaemonDatabase(':memory:');
    openDbs.push(db);
    const store = new DaemonStore({ db, now: () => 2_000 });
    const gitDiffExecutor = new GitDiffExecutor();
    const app = createApp(store, new ApprovalQueue({ store }), {
      gitDiffExecutor,
    });

    const invalidRes = await app.request('/api/sessions/%20%20/diff');
    expect(invalidRes.status).toBe(400);

    const missingRes = await app.request(getSessionDiffPath('unknown-sess'));
    expect(missingRes.status).toBe(404);

    store.ingestStatus({
      id: 'sess-diff',
      cwd: '/workspace/app',
      status: 'running',
    });

    vi.spyOn(gitDiffExecutor, 'getSessionDiff').mockResolvedValueOnce({
      sessionId: 'sess-diff',
      diff: 'diff --git a/a.ts b/a.ts\n',
      dirtyFiles: ['a.ts'],
      untrackedFiles: [],
    });
    const okRes = await app.request(getSessionDiffPath('sess-diff'));
    expect(okRes.status).toBe(200);
    expect(sessionDiffResponseSchema.parse(await okRes.json())).toEqual({
      sessionId: 'sess-diff',
      diff: 'diff --git a/a.ts b/a.ts\n',
      dirtyFiles: ['a.ts'],
      untrackedFiles: [],
    });

    const cases: Array<[GitDiffError['code'], number]> = [
      ['INVALID_CWD', 422],
      ['NOT_A_GIT_REPO', 422],
      ['REQUEST_ABORTED', 408],
      ['COMMAND_TIMEOUT', 504],
      ['DIFF_TOO_LARGE', 413],
      ['GIT_EXEC_ERROR', 502],
    ];
    for (const [code, expectedStatus] of cases) {
      vi.spyOn(gitDiffExecutor, 'getSessionDiff').mockRejectedValueOnce(
        new GitDiffError(code, `err ${code}`),
      );
      const errRes = await app.request(getSessionDiffPath('sess-diff'));
      expect(errRes.status).toBe(expectedStatus);
      const body = apiErrorResponseSchema.parse(await errRes.json());
      expect(body.code).toBe(code);
    }
  });

  it('handles POST /api/sessions/:id/reply validation, 404, 200, and executor errors', async () => {
    const db = new DaemonDatabase(':memory:');
    openDbs.push(db);
    const store = new DaemonStore({ db, now: () => 3_000 });
    const agyExecutor = new AgyExecutor();
    const app = createApp(store, new ApprovalQueue({ store }), { agyExecutor });

    const invalidJson = await app.request(getSessionReplyPath('sess-1'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    });
    expect(invalidJson.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await invalidJson.json()).code).toBe(
      'INVALID_JSON',
    );

    const invalidPayload = await app.request(getSessionReplyPath('sess-1'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '   ' }),
    });
    expect(invalidPayload.status).toBe(400);

    const missingRes = await app.request(getSessionReplyPath('missing-sess'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hello' }),
    });
    expect(missingRes.status).toBe(404);

    store.ingestStatus({
      id: 'sess-reply',
      cwd: '/workspace/app',
      status: 'running',
    });

    vi.spyOn(agyExecutor, 'reply').mockResolvedValueOnce({ output: 'ok' });
    const okRes = await app.request(getSessionReplyPath('sess-reply'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'continue' }),
    });
    expect(okRes.status).toBe(200);
    expect(sessionReplyResponseSchema.parse(await okRes.json())).toEqual({
      ok: true,
      sessionId: 'sess-reply',
      repliedAt: 3_000,
      output: 'ok',
    });

    const cases: Array<[AgyExecutorError['code'], number]> = [
      ['INVALID_CWD', 422],
      ['REQUEST_ABORTED', 408],
      ['COMMAND_TIMEOUT', 504],
      ['AGY_NOT_FOUND', 503],
      ['OUTPUT_TOO_LARGE', 502],
      ['AGY_EXEC_ERROR', 502],
      ['INVALID_HANDOFF_OUTPUT', 502],
    ];
    for (const [code, expectedStatus] of cases) {
      vi.spyOn(agyExecutor, 'reply').mockRejectedValueOnce(
        new AgyExecutorError(code, `err ${code}`),
      );
      const errRes = await app.request(getSessionReplyPath('sess-reply'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'continue' }),
      });
      expect(errRes.status).toBe(expectedStatus);
      const body = apiErrorResponseSchema.parse(await errRes.json());
      expect(body.code).toBe(code);
    }
  });

  it('handles POST /api/sessions/:id/handoff empty body, invalid JSON, 404, and 200', async () => {
    const db = new DaemonDatabase(':memory:');
    openDbs.push(db);
    const store = new DaemonStore({ db, now: () => 4_000 });
    const agyExecutor = new AgyExecutor();
    const app = createApp(store, new ApprovalQueue({ store }), { agyExecutor });

    const badJson = await app.request(getSessionHandoffPath('sess-1'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    });
    expect(badJson.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await badJson.json()).code).toBe(
      'INVALID_JSON',
    );

    const missingRes = await app.request(getSessionHandoffPath('missing'), {
      method: 'POST',
    });
    expect(missingRes.status).toBe(404);

    store.ingestStatus({
      id: 'sess-parent',
      title: 'Parent Task',
      cwd: '/workspace/app',
      status: 'idle',
    });

    vi.spyOn(agyExecutor, 'handoff').mockResolvedValueOnce({
      childSessionId: 'sess-child',
      targetCwd: '/workspace/app',
      summary: 'Ready to continue.',
    });
    const emptyBodyRes = await app.request(
      getSessionHandoffPath('sess-parent'),
      { method: 'POST' },
    );
    expect(emptyBodyRes.status).toBe(200);
    const body = sessionHandoffResponseSchema.parse(await emptyBodyRes.json());
    expect(body.parentSessionId).toBe('sess-parent');
    expect(body.childSession.id).toBe('sess-child');
    expect(body.childSession.parentSessionId).toBe('sess-parent');
    expect(body.summary).toBe('Ready to continue.');
  });

  it('rejects leading "-" session IDs with 400 VALIDATION_ERROR across session routes', async () => {
    const { app } = createTestApp();

    const diffRes = await app.request(getSessionDiffPath('-flag'));
    expect(diffRes.status).toBe(400);
    expect((await diffRes.json()) as { code: string }).toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    const replyRes = await app.request(getSessionReplyPath('-flag'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(replyRes.status).toBe(400);
    expect((await replyRes.json()) as { code: string }).toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    const handoffRes = await app.request(getSessionHandoffPath('--help'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(handoffRes.status).toBe(400);
    expect((await handoffRes.json()) as { code: string }).toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    const archiveRes = await app.request(getSessionArchivePath('-x'), {
      method: 'POST',
    });
    expect(archiveRes.status).toBe(400);
    expect((await archiveRes.json()) as { code: string }).toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it('forwards agyBin option to default createSessionLauncher and AgyExecutor', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-app-bin-'));
    try {
      const { store, app } = createTestApp({
        agyBin: '/nonexistent/custom-agy-app',
      });

      const createRes = await app.request(API_ROUTES.sessions, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, prompt: 'Test custom binary' }),
      });
      expect(createRes.status).toBe(503);
      const createBody = (await createRes.json()) as {
        code: string;
        error: string;
      };
      expect(createBody.code).toBe('LAUNCH_FAILED');
      expect(createBody.error).toContain('/nonexistent/custom-agy-app');

      store.ingestStatus({
        id: 'sess-bin-1',
        title: 'Custom Bin',
        cwd,
        status: 'idle',
      });
      const replyRes = await app.request(getSessionReplyPath('sess-bin-1'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Ping' }),
      });
      expect(replyRes.status).toBe(503);
      const replyBody = (await replyRes.json()) as {
        code: string;
        error: string;
      };
      expect(replyBody.code).toBe('AGY_NOT_FOUND');
      expect(replyBody.error).toContain('/nonexistent/custom-agy-app');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('emits SESSION_NOT_FOUND for missing sessions and preserves NOT_FOUND elsewhere', async () => {
    const { app } = createTestApp();

    const diffRes = await app.request(getSessionDiffPath('missing-sess'));
    expect(diffRes.status).toBe(404);
    expect(apiErrorResponseSchema.parse(await diffRes.json()).code).toBe(
      'SESSION_NOT_FOUND',
    );

    const replyRes = await app.request(getSessionReplyPath('missing-sess'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(replyRes.status).toBe(404);
    expect(apiErrorResponseSchema.parse(await replyRes.json()).code).toBe(
      'SESSION_NOT_FOUND',
    );

    const handoffRes = await app.request(
      getSessionHandoffPath('missing-sess'),
      { method: 'POST' },
    );
    expect(handoffRes.status).toBe(404);
    expect(apiErrorResponseSchema.parse(await handoffRes.json()).code).toBe(
      'SESSION_NOT_FOUND',
    );

    const archiveRes = await app.request(
      getSessionArchivePath('missing-sess'),
      { method: 'POST' },
    );
    expect(archiveRes.status).toBe(404);
    expect(apiErrorResponseSchema.parse(await archiveRes.json()).code).toBe(
      'SESSION_NOT_FOUND',
    );

    const decideRes = await app.request(
      getApprovalDecidePath('99999999-9999-4999-8999-999999999999'),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      },
    );
    expect(decideRes.status).toBe(404);
    expect(apiErrorResponseSchema.parse(await decideRes.json()).code).toBe(
      'NOT_FOUND',
    );
  });

  it('settles active and store-only approvals on archive and archived status ingest', async () => {
    const db = new DaemonDatabase(':memory:');
    openDbs.push(db);
    const store = new DaemonStore({ db, now: () => 5_000 });
    const ids = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ];
    const approvalQueue = new ApprovalQueue({
      store,
      generateId: () => ids.shift() ?? '33333333-3333-4333-8333-333333333333',
    });
    const app = createApp(store, approvalQueue);

    const waitResPromise = app.request(API_ROUTES.approvalsWait, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-arch',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: { command: 'pnpm test' },
      }),
    });

    await vi.waitFor(() => {
      expect(approvalQueue.getPendingCount()).toBe(1);
    });
    const storeOnlyId = '44444444-4444-4444-8444-444444444444';
    store.createPendingApproval({
      id: storeOnlyId,
      sessionId: 'sess-arch',
      cwd: '/workspace/app',
      toolName: 'write_file',
      toolInput: { path: 'a.ts' },
    });

    const archiveRes = await app.request(getSessionArchivePath('sess-arch'), {
      method: 'POST',
    });
    expect(archiveRes.status).toBe(200);

    const waitRes = await waitResPromise;
    expect(waitRes.status).toBe(200);
    expect(approvalWaitResponseSchema.parse(await waitRes.json())).toEqual({
      approvalId: '11111111-1111-4111-8111-111111111111',
      status: 'rejected',
      decision: 'deny',
      reason: 'Session archived',
    });

    expect(store.getSession('sess-arch')?.status).toBe('archived');
    expect(store.hasPendingApproval('sess-arch')).toBe(false);
    expect(store.getApproval(storeOnlyId)?.status).toBe('rejected');

    const lateDecide = await app.request(
      getApprovalDecidePath('11111111-1111-4111-8111-111111111111'),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      },
    );
    expect(lateDecide.status).toBe(409);
    expect(apiErrorResponseSchema.parse(await lateDecide.json()).code).toBe(
      'CONFLICT',
    );

    // Settles approvals when POST /api/ingest/status transitions to archived
    const ingestWaitPromise = app.request(API_ROUTES.approvalsWait, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-ingest-arch',
        cwd: '/workspace/app',
        toolName: 'run_command',
        toolInput: {},
      }),
    });
    await vi.waitFor(() => {
      expect(approvalQueue.getPendingCount()).toBe(1);
    });

    const ingestArchRes = await app.request(API_ROUTES.ingestStatus, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'sess-ingest-arch',
        cwd: '/workspace/app',
        status: 'archived',
      }),
    });
    expect(ingestArchRes.status).toBe(200);

    const ingestWaitRes = await ingestWaitPromise;
    expect(ingestWaitRes.status).toBe(200);
    expect(
      approvalWaitResponseSchema.parse(await ingestWaitRes.json()),
    ).toEqual({
      approvalId: '22222222-2222-4222-8222-222222222222',
      status: 'rejected',
      decision: 'deny',
      reason: 'Session archived',
    });
    expect(store.hasPendingApproval('sess-ingest-arch')).toBe(false);
  });

  it('rejects /reply and /handoff on archived sessions with 409 SESSION_ARCHIVED', async () => {
    const agyExecutor = new AgyExecutor();
    const replySpy = vi.spyOn(agyExecutor, 'reply');
    const handoffSpy = vi.spyOn(agyExecutor, 'handoff');
    const { app, store } = createTestApp({ agyExecutor });

    store.ingestStatus({
      id: 'sess-dead',
      cwd: '/workspace/app',
      status: 'archived',
    });

    const replyRes = await app.request(getSessionReplyPath('sess-dead'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hello' }),
    });
    expect(replyRes.status).toBe(409);
    expect(apiErrorResponseSchema.parse(await replyRes.json()).code).toBe(
      'SESSION_ARCHIVED',
    );

    const handoffRes = await app.request(getSessionHandoffPath('sess-dead'), {
      method: 'POST',
    });
    expect(handoffRes.status).toBe(409);
    expect(apiErrorResponseSchema.parse(await handoffRes.json()).code).toBe(
      'SESSION_ARCHIVED',
    );

    expect(replySpy).not.toHaveBeenCalled();
    expect(handoffSpy).not.toHaveBeenCalled();
  });

  it('enforces per-session SESSION_BUSY mutual exclusion across /reply and /handoff', async () => {
    const agyExecutor = new AgyExecutor();
    const { app, store } = createTestApp({ agyExecutor });

    store.ingestStatus({
      id: 'sess-1',
      cwd: '/workspace/app',
      status: 'idle',
    });
    store.ingestStatus({
      id: 'sess-2',
      cwd: '/workspace/app',
      status: 'idle',
    });

    let resolveFirstReply!: (value: { output: string }) => void;
    const firstReplyPromise = new Promise<{ output: string }>((resolve) => {
      resolveFirstReply = resolve;
    });

    const replySpy = vi
      .spyOn(agyExecutor, 'reply')
      .mockReturnValueOnce(firstReplyPromise)
      .mockResolvedValueOnce({ output: 'other-session-ok' });

    const inFlightReply = app.request(getSessionReplyPath('sess-1'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'first' }),
    });
    await Promise.resolve();

    // Concurrent reply on same session -> 409 SESSION_BUSY
    const busyReply = await app.request(getSessionReplyPath('sess-1'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'second' }),
    });
    expect(busyReply.status).toBe(409);
    expect(apiErrorResponseSchema.parse(await busyReply.json()).code).toBe(
      'SESSION_BUSY',
    );

    // Concurrent handoff on same session -> 409 SESSION_BUSY
    const busyHandoff = await app.request(getSessionHandoffPath('sess-1'), {
      method: 'POST',
    });
    expect(busyHandoff.status).toBe(409);
    expect(apiErrorResponseSchema.parse(await busyHandoff.json()).code).toBe(
      'SESSION_BUSY',
    );

    // Concurrent reply on different session -> 200 OK
    const otherSessionRes = await app.request(getSessionReplyPath('sess-2'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'parallel' }),
    });
    expect(otherSessionRes.status).toBe(200);

    resolveFirstReply({ output: 'done' });
    expect((await inFlightReply).status).toBe(200);
    expect(replySpy).toHaveBeenCalledTimes(2);

    // Concurrent handoff + handoff and lock release on rejection
    let rejectFirstHandoff!: (err: Error) => void;
    const firstHandoffPromise = new Promise<{
      childSessionId: string;
      targetCwd: string;
      summary: string;
    }>((_, reject) => {
      rejectFirstHandoff = reject;
    });

    vi.spyOn(agyExecutor, 'handoff')
      .mockReturnValueOnce(firstHandoffPromise)
      .mockResolvedValueOnce({
        childSessionId: 'child-2',
        targetCwd: '/workspace/app',
        summary: 'recovered',
      });

    const inFlightHandoff = app.request(getSessionHandoffPath('sess-1'), {
      method: 'POST',
    });
    await Promise.resolve();

    const busyHandoff2 = await app.request(getSessionHandoffPath('sess-1'), {
      method: 'POST',
    });
    expect(busyHandoff2.status).toBe(409);
    expect(apiErrorResponseSchema.parse(await busyHandoff2.json()).code).toBe(
      'SESSION_BUSY',
    );

    rejectFirstHandoff(new AgyExecutorError('AGY_EXEC_ERROR', 'failed'));
    expect((await inFlightHandoff).status).toBe(502);

    // Lock was released after error, so subsequent handoff succeeds
    const retryHandoff = await app.request(getSessionHandoffPath('sess-1'), {
      method: 'POST',
    });
    expect(retryHandoff.status).toBe(200);
  });
});
