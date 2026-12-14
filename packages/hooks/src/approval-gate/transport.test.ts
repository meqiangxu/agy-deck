import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseApprovalWaitResponse,
  requestApprovalFromDaemon,
  resolveApprovalTimeoutMs,
  resolveExplicitApprovalTimeoutMs,
} from './transport.js';

const BASE_PAYLOAD = {
  sessionId: 'sess-transport-unit',
  cwd: '/tmp/transport-unit',
  toolName: 'run_command',
  toolInput: { command: 'echo ok' },
};

class FakeClientRequest extends EventEmitter {
  destroyed = false;
  destroy = vi.fn(() => {
    this.destroyed = true;
    return this;
  });
  end = vi.fn(() => this);
}

type FakeIncomingMessage = PassThrough & {
  statusCode?: number;
  complete: boolean;
};

function createFakeResponse(
  statusCode: number | undefined,
  complete: boolean,
): FakeIncomingMessage {
  const res = new PassThrough() as FakeIncomingMessage;
  if (statusCode !== undefined) {
    res.statusCode = statusCode;
  }
  res.complete = complete;
  return res;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resolveApprovalTimeoutMs', () => {
  it('prefers explicit timeoutMs and falls back to fallbackTimeoutMs', () => {
    expect(
      resolveApprovalTimeoutMs({
        timeoutMs: 1234.9,
        fallbackTimeoutMs: 9999,
        env: { AGY_DECK_APPROVAL_TIMEOUT_MS: '5555' },
      }),
    ).toBe(1234);

    expect(
      resolveApprovalTimeoutMs({
        fallbackTimeoutMs: 4321.7,
        env: {},
      }),
    ).toBe(4321);
  });
});

describe('resolveExplicitApprovalTimeoutMs', () => {
  it('returns undefined when unset, blank, invalid, or non-positive', () => {
    vi.stubEnv('AGY_DECK_APPROVAL_TIMEOUT_MS', '9999');
    try {
      expect(resolveExplicitApprovalTimeoutMs({ env: {} })).toBeUndefined();
      expect(
        resolveExplicitApprovalTimeoutMs({
          env: { AGY_DECK_APPROVAL_TIMEOUT_MS: '   ' },
        }),
      ).toBeUndefined();
      expect(
        resolveExplicitApprovalTimeoutMs({
          env: { AGY_DECK_APPROVAL_TIMEOUT_MS: 'abc' },
        }),
      ).toBeUndefined();
      expect(
        resolveExplicitApprovalTimeoutMs({
          timeoutMs: 0,
          fallbackTimeoutMs: -5,
          env: { AGY_DECK_APPROVAL_TIMEOUT_MS: '0' },
        }),
      ).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('prefers options.timeoutMs > env > fallbackTimeoutMs', () => {
    expect(
      resolveExplicitApprovalTimeoutMs({
        timeoutMs: 120.8,
        fallbackTimeoutMs: 500,
        env: { AGY_DECK_APPROVAL_TIMEOUT_MS: '250' },
      }),
    ).toBe(120);
    expect(
      resolveExplicitApprovalTimeoutMs({
        fallbackTimeoutMs: 500,
        env: { AGY_DECK_APPROVAL_TIMEOUT_MS: '250.9' },
      }),
    ).toBe(250);
    expect(
      resolveExplicitApprovalTimeoutMs({
        fallbackTimeoutMs: 500.4,
        env: {},
      }),
    ).toBe(500);
  });
});

describe('parseApprovalWaitResponse', () => {
  it('rejects empty, non-object, and malformed payloads', () => {
    expect(parseApprovalWaitResponse('   ')).toBeNull();
    expect(parseApprovalWaitResponse('[]')).toBeNull();
    expect(parseApprovalWaitResponse('null')).toBeNull();
    expect(
      parseApprovalWaitResponse(
        JSON.stringify({
          approvalId: 123,
          status: 'approved',
          decision: 'allow',
        }),
      ),
    ).toBeNull();
    expect(
      parseApprovalWaitResponse(
        JSON.stringify({
          approvalId: '11111111-1111-4111-8111-111111111111',
          status: 'approved',
          decision: 'maybe',
        }),
      ),
    ).toBeNull();
  });
});

describe('requestApprovalFromDaemon', () => {
  it('returns aborted immediately when signal is pre-aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const requestSpy = vi.spyOn(http, 'request');

    const result = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
      signal: controller.signal,
    });

    expect(result).toEqual({ ok: false, aborted: true });
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('rejects invalid endpoint URLs and unsupported protocols', async () => {
    const badUrl = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'not-a-url',
    });
    expect(badUrl).toEqual({
      ok: false,
      aborted: false,
      code: 'invalid_endpoint',
      reason: 'Invalid daemon approval endpoint URL',
    });

    const badProto = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'ftp://127.0.0.1:4099/api/approvals/wait',
    });
    expect(badProto).toEqual({
      ok: false,
      aborted: false,
      code: 'invalid_endpoint',
      reason: 'Unsupported daemon protocol: ftp:',
    });
  });

  it('supports https endpoints via lazy node:https import', async () => {
    const probeServer = http.createServer();
    await new Promise<void>((resolve) => {
      probeServer.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });
    const address = probeServer.address();
    const port =
      address !== null && typeof address === 'object' ? address.port : 0;
    await new Promise<void>((resolve) => {
      probeServer.close(() => {
        resolve();
      });
    });

    const result = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: `https://127.0.0.1:${String(port)}/api/approvals/wait`,
      timeoutMs: 1_000,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.aborted).toBe(false);
      if (!result.aborted) {
        expect(result.code).toBe('network');
      }
    }
  });

  it('fails when multi-chunk response exceeds maxResponseBytes', async () => {
    const fakeReq = new FakeClientRequest();
    const fakeRes = createFakeResponse(200, true);

    vi.spyOn(http, 'request').mockImplementation((...args: unknown[]) => {
      const cb = args.find((arg) => typeof arg === 'function') as
        ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(fakeRes as unknown as http.IncomingMessage);
        fakeRes.emit('data', Buffer.from('12345'));
        fakeRes.emit('data', '678901');
      });
      return fakeReq as unknown as http.ClientRequest;
    });

    const result = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
      maxResponseBytes: 10,
    });

    expect(fakeReq.destroy).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      ok: false,
      aborted: false,
      code: 'invalid_response',
      reason: 'Daemon approval response exceeded maximum size',
    });
  });

  it('handles premature end when res.complete is false', async () => {
    const fakeReq = new FakeClientRequest();
    const fakeRes = createFakeResponse(200, false);

    vi.spyOn(http, 'request').mockImplementation((...args: unknown[]) => {
      const cb = args.find((arg) => typeof arg === 'function') as
        ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(fakeRes as unknown as http.IncomingMessage);
        fakeRes.emit('data', '{"partial":');
        fakeRes.emit('end');
      });
      return fakeReq as unknown as http.ClientRequest;
    });

    const result = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
    });

    expect(result).toEqual({
      ok: false,
      aborted: false,
      code: 'network',
      reason: 'Daemon closed connection before completing response',
    });
  });

  it('handles premature close when res.complete is false', async () => {
    const fakeReq = new FakeClientRequest();
    const fakeRes = createFakeResponse(200, false);

    vi.spyOn(http, 'request').mockImplementation((...args: unknown[]) => {
      const cb = args.find((arg) => typeof arg === 'function') as
        ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(fakeRes as unknown as http.IncomingMessage);
        fakeRes.emit('close');
      });
      return fakeReq as unknown as http.ClientRequest;
    });

    const result = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
    });

    expect(result).toEqual({
      ok: false,
      aborted: false,
      code: 'network',
      reason: 'Daemon closed connection unexpectedly',
    });
  });

  it('handles response stream error and undefined statusCode', async () => {
    const fakeReq1 = new FakeClientRequest();
    const fakeRes1 = createFakeResponse(200, false);

    vi.spyOn(http, 'request').mockImplementationOnce((...args: unknown[]) => {
      const cb = args.find((arg) => typeof arg === 'function') as
        ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(fakeRes1 as unknown as http.IncomingMessage);
        fakeRes1.emit('error', new Error('stream failed'));
      });
      return fakeReq1 as unknown as http.ClientRequest;
    });

    const errResult = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
    });
    expect(errResult).toEqual({
      ok: false,
      aborted: false,
      code: 'network',
      reason: 'Error reading daemon approval response',
    });

    const fakeReq2 = new FakeClientRequest();
    const fakeRes2 = createFakeResponse(undefined, true);
    vi.spyOn(http, 'request').mockImplementationOnce((...args: unknown[]) => {
      const cb = args.find((arg) => typeof arg === 'function') as
        ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(fakeRes2 as unknown as http.IncomingMessage);
      });
      return fakeReq2 as unknown as http.ClientRequest;
    });

    const statusResult = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
    });
    expect(statusResult).toEqual({
      ok: false,
      aborted: false,
      code: 'http_status',
      reason: 'Daemon returned HTTP 0',
    });
  });

  it('handles req error with empty message and synchronous throws', async () => {
    const fakeReq = new FakeClientRequest();
    vi.spyOn(http, 'request').mockImplementationOnce(() => {
      queueMicrotask(() => {
        fakeReq.emit('error', new Error(''));
      });
      return fakeReq as unknown as http.ClientRequest;
    });

    const emptyErrResult = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
    });
    expect(emptyErrResult).toEqual({
      ok: false,
      aborted: false,
      code: 'network',
      reason: 'Daemon request failed',
    });

    vi.spyOn(http, 'request').mockImplementationOnce(() => {
      throw new Error('sync err');
    });
    const syncErrResult = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
    });
    expect(syncErrResult).toEqual({
      ok: false,
      aborted: false,
      code: 'network',
      reason: 'sync err',
    });

    vi.spyOn(http, 'request').mockImplementationOnce(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'string err';
    });
    const nonErrResult = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
    });
    expect(nonErrResult).toEqual({
      ok: false,
      aborted: false,
      code: 'network',
      reason: 'Failed to send approval request',
    });
  });

  it('omits timeoutMs from serialized body when unset and strips invalid payload timeoutMs', async () => {
    const sentBodies: string[] = [];
    const mockSuccess = (): void => {
      const fakeReq = new FakeClientRequest();
      fakeReq.end = vi.fn((chunk?: unknown) => {
        if (typeof chunk === 'string') {
          sentBodies.push(chunk);
        } else if (Buffer.isBuffer(chunk)) {
          sentBodies.push(chunk.toString('utf8'));
        } else {
          sentBodies.push('');
        }
        return fakeReq;
      });
      const fakeRes = createFakeResponse(200, true);
      vi.spyOn(http, 'request').mockImplementationOnce((...args: unknown[]) => {
        const cb = args.find((arg) => typeof arg === 'function') as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(fakeRes as unknown as http.IncomingMessage);
          fakeRes.emit(
            'data',
            JSON.stringify({
              approvalId: '11111111-1111-4111-8111-111111111111',
              status: 'approved',
              decision: 'allow',
            }),
          );
          fakeRes.emit('end');
        });
        return fakeReq as unknown as http.ClientRequest;
      });
    };

    mockSuccess();
    const unsetResult = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
      env: {},
    });
    expect(unsetResult.ok).toBe(true);
    const unsetJson = JSON.parse(sentBodies[0] ?? '{}') as Record<
      string,
      unknown
    >;
    expect(Object.hasOwn(unsetJson, 'timeoutMs')).toBe(false);

    mockSuccess();
    const invalidPayloadResult = await requestApprovalFromDaemon(
      { ...BASE_PAYLOAD, timeoutMs: -5 },
      {
        endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
        env: {},
      },
    );
    expect(invalidPayloadResult.ok).toBe(true);
    const invalidJson = JSON.parse(sentBodies[1] ?? '{}') as Record<
      string,
      unknown
    >;
    expect(Object.hasOwn(invalidJson, 'timeoutMs')).toBe(false);
  });

  it('aborts cleanly if signal fires during lazy node:https import', async () => {
    const controller = new AbortController();
    const httpsSpy = vi.spyOn(https, 'request').mockImplementation(() => {
      throw new Error('https.request should not be called');
    });

    const promise = requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'https://127.0.0.1:4099/api/approvals/wait',
      signal: controller.signal,
    });
    controller.abort();

    const result = await promise;
    expect(result).toEqual({ ok: false, aborted: true });
    expect(httpsSpy).not.toHaveBeenCalled();
  });

  it('preserves abort, timeout, and oversize outcomes when destroy emits error', async () => {
    const abortReq = new FakeClientRequest();
    abortReq.destroy.mockImplementation(() => {
      abortReq.destroyed = true;
      abortReq.emit('error', new Error('socket closed'));
      return abortReq;
    });
    vi.spyOn(http, 'request').mockImplementationOnce(
      () => abortReq as unknown as http.ClientRequest,
    );

    const controller = new AbortController();
    const abortPromise = requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
      timeoutMs: 1_000,
      signal: controller.signal,
    });
    queueMicrotask(() => {
      controller.abort();
    });
    await expect(abortPromise).resolves.toEqual({ ok: false, aborted: true });
    expect(abortReq.destroy).toHaveBeenCalledTimes(1);

    const timeoutReq = new FakeClientRequest();
    timeoutReq.destroy.mockImplementation(() => {
      timeoutReq.destroyed = true;
      timeoutReq.emit('error', new Error('socket closed'));
      return timeoutReq;
    });
    vi.spyOn(http, 'request').mockImplementationOnce(
      () => timeoutReq as unknown as http.ClientRequest,
    );

    const timeoutResult = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
      timeoutMs: 10,
    });
    expect(timeoutResult).toMatchObject({
      ok: false,
      aborted: false,
      code: 'timeout',
    });
    expect(timeoutReq.destroy).toHaveBeenCalledTimes(1);

    const oversizeReq = new FakeClientRequest();
    const oversizeRes = createFakeResponse(200, true);
    oversizeReq.destroy.mockImplementation(() => {
      oversizeReq.destroyed = true;
      oversizeReq.emit('error', new Error('socket closed'));
      return oversizeReq;
    });
    vi.spyOn(http, 'request').mockImplementationOnce((...args: unknown[]) => {
      const cb = args.find((arg) => typeof arg === 'function') as
        ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(oversizeRes as unknown as http.IncomingMessage);
        oversizeRes.emit('data', Buffer.from('123456'));
      });
      return oversizeReq as unknown as http.ClientRequest;
    });

    const oversizeResult = await requestApprovalFromDaemon(BASE_PAYLOAD, {
      endpoint: 'http://127.0.0.1:4099/api/approvals/wait',
      maxResponseBytes: 5,
    });
    expect(oversizeResult).toEqual({
      ok: false,
      aborted: false,
      code: 'invalid_response',
      reason: 'Daemon approval response exceeded maximum size',
    });
    expect(oversizeReq.destroy).toHaveBeenCalledTimes(1);
  });
});
