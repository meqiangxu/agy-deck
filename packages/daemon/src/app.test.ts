import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  apiErrorResponseSchema,
  createSessionResponseSchema,
  getApprovalDecidePath,
} from '@agy-deck/shared';
import { type CreateAppOptions, createApp } from './app.js';
import { ApprovalAbortedError, ApprovalQueue } from './approval-queue.js';
import { DaemonDatabase } from './db.js';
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
});
