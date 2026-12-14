import http from 'node:http';
import {
  API_ROUTES,
  type ApprovalDecision,
  type ApprovalWaitRequest,
  type ApprovalWaitResponse,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  type ResolvedApprovalStatus,
} from '@agy-deck/shared';
import { resolveDaemonRouteEndpoint } from '../endpoint.js';
import { type ApprovalTransportResult } from './types.js';

export const DEFAULT_MAX_APPROVAL_RESPONSE_BYTES = 64 * 1024;
export const DEFAULT_APPROVAL_TRANSPORT_GRACE_MS = 5_000;

/**
 * Computes the client-side socket hang-guard timeout so the daemon's own
 * approval timeout always fires before the client aborts the connection.
 */
export function computeTransportTimeoutMs(payloadTimeoutMs: number): number {
  const clampedPayloadMs = Math.max(1, Math.floor(payloadTimeoutMs));
  const graceMs = Math.max(
    50,
    Math.min(DEFAULT_APPROVAL_TRANSPORT_GRACE_MS, clampedPayloadMs),
  );
  return clampedPayloadMs + graceMs;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALID_RESOLVED_STATUSES: Record<ResolvedApprovalStatus, true> = {
  approved: true,
  rejected: true,
  timeout: true,
};

const VALID_DECISIONS: Record<ApprovalDecision, true> = {
  allow: true,
  deny: true,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolves the daemon approval-wait endpoint from options or environment
 * variables, falling back silently to the default endpoint if malformed.
 */
export function resolveApprovalEndpoint(options?: {
  baseUrl?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  return resolveDaemonRouteEndpoint(API_ROUTES.approvalsWait, options);
}

/**
 * Resolves an explicitly configured approval-wait timeout in milliseconds from
 * options, environment variables, or a parsed payload fallback, returning
 * `undefined` when none is configured so the daemon's own default applies.
 */
export function resolveExplicitApprovalTimeoutMs(options?: {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  fallbackTimeoutMs?: number;
}): number | undefined {
  if (
    options?.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
  ) {
    return Math.max(1, Math.floor(options.timeoutMs));
  }

  const rawEnv = (options?.env ?? process.env).AGY_DECK_APPROVAL_TIMEOUT_MS;
  if (rawEnv !== undefined) {
    const trimmed = rawEnv.trim();
    if (trimmed.length > 0) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.max(1, Math.floor(parsed));
      }
    }
  }

  if (
    options?.fallbackTimeoutMs !== undefined &&
    Number.isFinite(options.fallbackTimeoutMs) &&
    options.fallbackTimeoutMs > 0
  ) {
    return Math.max(1, Math.floor(options.fallbackTimeoutMs));
  }

  return undefined;
}

/**
 * Resolves the approval-wait HTTP timeout in milliseconds, falling back to
 * {@link DEFAULT_APPROVAL_TIMEOUT_MS} when unset or invalid.
 */
export function resolveApprovalTimeoutMs(options?: {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  fallbackTimeoutMs?: number;
}): number {
  return (
    resolveExplicitApprovalTimeoutMs(options) ?? DEFAULT_APPROVAL_TIMEOUT_MS
  );
}

/**
 * Validates and parses raw JSON from `POST /api/approvals/wait` without
 * importing Zod into the runtime bundle.
 */
export function parseApprovalWaitResponse(
  rawBody: string,
): ApprovalWaitResponse | null {
  const trimmed = rawBody.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!isRecord(parsed)) {
    return null;
  }

  if (typeof parsed.approvalId !== 'string') {
    return null;
  }
  const approvalId = parsed.approvalId.trim();
  if (!UUID_REGEX.test(approvalId)) {
    return null;
  }

  if (
    typeof parsed.status !== 'string' ||
    !Object.hasOwn(VALID_RESOLVED_STATUSES, parsed.status)
  ) {
    return null;
  }
  const status = parsed.status as ResolvedApprovalStatus;

  if (
    typeof parsed.decision !== 'string' ||
    !Object.hasOwn(VALID_DECISIONS, parsed.decision)
  ) {
    return null;
  }
  const decision = parsed.decision as ApprovalDecision;

  if (status === 'approved' && decision !== 'allow') {
    return null;
  }
  if (status === 'rejected' && decision !== 'deny') {
    return null;
  }

  if (parsed.reason !== undefined && typeof parsed.reason !== 'string') {
    return null;
  }

  return {
    approvalId,
    status,
    decision,
    ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
  };
}

/**
 * Sends a blocking approval-wait request to the local daemon using `node:http`
 * (or lazy `node:https`) with wall-clock timeout and `AbortSignal` support.
 */
export async function requestApprovalFromDaemon(
  payload: ApprovalWaitRequest,
  options?: {
    endpoint?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    maxResponseBytes?: number;
  },
): Promise<ApprovalTransportResult> {
  const signal = options?.signal;
  const isAborted = (): boolean => signal?.aborted === true;

  if (isAborted()) {
    return { ok: false, aborted: true };
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(
      options?.endpoint ??
        resolveApprovalEndpoint(
          options?.env !== undefined ? { env: options.env } : undefined,
        ),
    );
  } catch {
    return {
      ok: false,
      aborted: false,
      code: 'invalid_endpoint',
      reason: 'Invalid daemon approval endpoint URL',
    };
  }

  let requester: typeof http.request;
  if (targetUrl.protocol === 'https:') {
    const httpsModule = await import('node:https');
    if (isAborted()) {
      return { ok: false, aborted: true };
    }
    requester = httpsModule.default.request;
  } else if (targetUrl.protocol === 'http:') {
    requester = http.request;
  } else {
    return {
      ok: false,
      aborted: false,
      code: 'invalid_endpoint',
      reason: `Unsupported daemon protocol: ${targetUrl.protocol}`,
    };
  }

  const explicitTimeoutMs = resolveExplicitApprovalTimeoutMs({
    ...(options?.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
    ...(options?.env !== undefined ? { env: options.env } : {}),
    ...(payload.timeoutMs !== undefined
      ? { fallbackTimeoutMs: payload.timeoutMs }
      : {}),
  });
  const maxResponseBytes =
    options?.maxResponseBytes ?? DEFAULT_MAX_APPROVAL_RESPONSE_BYTES;

  const payloadTimeoutMs =
    explicitTimeoutMs !== undefined
      ? Math.min(explicitTimeoutMs, DEFAULT_APPROVAL_TIMEOUT_MS)
      : undefined;
  const transportTimeoutMs = computeTransportTimeoutMs(
    payloadTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
  );
  const requestPayload: ApprovalWaitRequest = {
    sessionId: payload.sessionId,
    cwd: payload.cwd,
    toolName: payload.toolName,
    toolInput: payload.toolInput,
    ...(payloadTimeoutMs !== undefined ? { timeoutMs: payloadTimeoutMs } : {}),
  };
  const body = JSON.stringify(requestPayload);

  return new Promise<ApprovalTransportResult>((resolve) => {
    let settled = false;
    let req: http.ClientRequest | undefined;

    const finish = (result: ApprovalTransportResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = (): void => {
      finish({ ok: false, aborted: true });
      req?.destroy();
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        aborted: false,
        code: 'timeout',
        reason: `Approval request timed out after ${String(transportTimeoutMs)}ms`,
      });
      req?.destroy();
    }, transportTimeoutMs);

    options?.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      req = requester(
        targetUrl,
        {
          method: 'POST',
          agent: false,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(body)),
            Connection: 'close',
          },
        },
        (res) => {
          const statusCode = res.statusCode ?? 0;
          if (statusCode < 200 || statusCode >= 300) {
            res.resume();
            finish({
              ok: false,
              aborted: false,
              code: 'http_status',
              reason: `Daemon returned HTTP ${String(statusCode)}`,
            });
            return;
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > maxResponseBytes) {
              finish({
                ok: false,
                aborted: false,
                code: 'invalid_response',
                reason: 'Daemon approval response exceeded maximum size',
              });
              req?.destroy();
              return;
            }
            chunks.push(buf);
          });

          res.on('end', () => {
            if (!res.complete) {
              finish({
                ok: false,
                aborted: false,
                code: 'network',
                reason: 'Daemon closed connection before completing response',
              });
              return;
            }
            const rawResponse = Buffer.concat(chunks).toString('utf8');
            const parsed = parseApprovalWaitResponse(rawResponse);
            if (parsed === null) {
              finish({
                ok: false,
                aborted: false,
                code: 'invalid_response',
                reason: 'Daemon returned an invalid approval response',
              });
              return;
            }
            finish({ ok: true, response: parsed });
          });

          res.on('close', () => {
            if (!settled && !res.complete) {
              finish({
                ok: false,
                aborted: false,
                code: 'network',
                reason: 'Daemon closed connection unexpectedly',
              });
            }
          });

          res.on('error', () => {
            finish({
              ok: false,
              aborted: false,
              code: 'network',
              reason: 'Error reading daemon approval response',
            });
          });
        },
      );

      req.on('error', (error) => {
        finish({
          ok: false,
          aborted: false,
          code: 'network',
          reason:
            error.message.length > 0
              ? `Daemon request failed: ${error.message}`
              : 'Daemon request failed',
        });
      });

      req.end(body);
    } catch (error) {
      const message =
        error instanceof Error && error.message.length > 0
          ? error.message
          : 'Failed to send approval request';
      finish({
        ok: false,
        aborted: false,
        code: 'network',
        reason: message,
      });
    }
  });
}
