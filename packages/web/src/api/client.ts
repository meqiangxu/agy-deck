import {
  API_ROUTES,
  type ApprovalDecideRequest,
  type ApprovalDecideResponse,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type DebugMockResponse,
  type GetSessionsResponse,
  type SessionArchiveResponse,
  type SessionDiffResponse,
  type SessionHandoffRequest,
  type SessionHandoffResponse,
  type SessionReplyRequest,
  type SessionReplyResponse,
  apiErrorResponseSchema,
  approvalDecideRequestSchema,
  approvalDecideResponseSchema,
  approvalIdSchema,
  createSessionRequestSchema,
  createSessionResponseSchema,
  debugMockResponseSchema,
  getApprovalDecidePath,
  getSessionArchivePath,
  getSessionDiffPath,
  getSessionHandoffPath,
  getSessionReplyPath,
  getSessionsResponseSchema,
  sessionArchiveResponseSchema,
  sessionDiffResponseSchema,
  sessionHandoffRequestSchema,
  sessionHandoffResponseSchema,
  sessionIdSchema,
  sessionReplyRequestSchema,
  sessionReplyResponseSchema,
} from '@agy-deck/shared';
import { resolveApiBaseUrl } from '../config/endpoints.js';

interface SchemaParser<T> {
  safeParse(
    input: unknown,
  ):
    { success: true; data: T } | { success: false; error: { message: string } };
}

/** Error thrown when the daemon HTTP API returns a non-2xx response. */
export class DaemonApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly details: unknown;
  readonly isUnavailable: boolean;

  constructor(
    message: string,
    status: number,
    code?: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'DaemonApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.isUnavailable = status === 404 || status === 501;
  }
}

const GENERIC_NOT_FOUND_MESSAGES = new Set([
  '',
  'not found',
  'http 404',
  '404 not found',
]);

/**
 * Classifies whether an error indicates that a daemon route is not implemented
 * or unavailable (`501`, `404` `ROUTE_NOT_FOUND`, or generic `404`
 * "Not found"), as opposed to a resource-not-found error such as
 * `SESSION_NOT_FOUND`.
 */
export function isRouteUnavailableError(error: unknown): boolean {
  if (!(error instanceof DaemonApiError)) {
    return false;
  }
  if (error.status === 501) {
    return true;
  }
  if (error.status !== 404) {
    return false;
  }
  if (error.code === 'SESSION_NOT_FOUND') {
    return false;
  }
  if (error.code === 'ROUTE_NOT_FOUND') {
    return true;
  }
  if (error.code === undefined || error.code === 'NOT_FOUND') {
    return GENERIC_NOT_FOUND_MESSAGES.has(error.message.trim().toLowerCase());
  }
  return false;
}

/** Options for standalone session action HTTP calls. */
export interface SessionActionRequestOptions {
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof globalThis.fetch;
}

/** Configuration options for creating a daemon HTTP API client. */
export interface DaemonApiClientOptions {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
}

/** Typed HTTP API client for communicating with `@agy-deck/daemon`. */
export interface DaemonApiClient {
  getSessions(signal?: AbortSignal): Promise<GetSessionsResponse>;
  decideApproval(
    approvalId: string,
    input: ApprovalDecideRequest,
    signal?: AbortSignal,
  ): Promise<ApprovalDecideResponse>;
  archiveSession(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SessionArchiveResponse>;
  getSessionDiff(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SessionDiffResponse>;
  postSessionReply(
    sessionId: string,
    input: SessionReplyRequest,
    signal?: AbortSignal,
  ): Promise<SessionReplyResponse>;
  handoffSession(
    sessionId: string,
    input?: SessionHandoffRequest,
    signal?: AbortSignal,
  ): Promise<SessionHandoffResponse>;
  createSession(
    input: CreateSessionRequest,
    signal?: AbortSignal,
  ): Promise<CreateSessionResponse>;
  seedMockData(signal?: AbortSignal): Promise<DebugMockResponse>;
}

async function parseJsonBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) {
    throw new Error(`Empty response body (HTTP ${String(response.status)})`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(
      `Invalid JSON response from daemon (HTTP ${String(response.status)})`,
    );
  }
}

async function parseApiError(response: Response): Promise<DaemonApiError> {
  try {
    const raw = (await response.json()) as unknown;
    const parsed = apiErrorResponseSchema.safeParse(raw);
    if (parsed.success) {
      return new DaemonApiError(
        parsed.data.error,
        response.status,
        parsed.data.code,
        parsed.data.details,
      );
    }
  } catch {
    // Fall back to HTTP status text when error body is not JSON.
  }

  const fallbackMessage =
    response.statusText || `HTTP ${String(response.status)}`;
  return new DaemonApiError(fallbackMessage, response.status);
}

async function requestJson<T>(
  fetchFn: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  schema: SchemaParser<T>,
): Promise<T> {
  const response = await fetchFn(url, init);
  if (!response.ok) {
    throw await parseApiError(response);
  }

  const payload = await parseJsonBody(response);
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(`Invalid daemon response schema: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** Creates a schema-validated daemon HTTP API client. */
export function createDaemonApiClient(
  options: DaemonApiClientOptions = {},
): DaemonApiClient {
  const baseUrl = resolveApiBaseUrl(options.baseUrl);
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);

  const buildUrl = (path: string): string => `${baseUrl}${path}`;

  return {
    getSessions(signal?: AbortSignal): Promise<GetSessionsResponse> {
      return requestJson(
        fetchFn,
        buildUrl(API_ROUTES.sessions),
        { method: 'GET', signal },
        getSessionsResponseSchema,
      );
    },

    async decideApproval(
      approvalId: string,
      input: ApprovalDecideRequest,
      signal?: AbortSignal,
    ): Promise<ApprovalDecideResponse> {
      const validId = approvalIdSchema.parse(approvalId);
      const validInput = approvalDecideRequestSchema.parse(input);
      return requestJson(
        fetchFn,
        buildUrl(getApprovalDecidePath(validId)),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(validInput),
          signal,
        },
        approvalDecideResponseSchema,
      );
    },

    async archiveSession(
      sessionId: string,
      signal?: AbortSignal,
    ): Promise<SessionArchiveResponse> {
      const validId = sessionIdSchema.parse(sessionId);
      return requestJson(
        fetchFn,
        buildUrl(getSessionArchivePath(validId)),
        { method: 'POST', signal },
        sessionArchiveResponseSchema,
      );
    },

    async getSessionDiff(
      sessionId: string,
      signal?: AbortSignal,
    ): Promise<SessionDiffResponse> {
      const validId = sessionIdSchema.parse(sessionId);
      return requestJson(
        fetchFn,
        buildUrl(getSessionDiffPath(validId)),
        {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal,
        },
        sessionDiffResponseSchema,
      );
    },

    async postSessionReply(
      sessionId: string,
      input: SessionReplyRequest,
      signal?: AbortSignal,
    ): Promise<SessionReplyResponse> {
      const validId = sessionIdSchema.parse(sessionId);
      const validInput = sessionReplyRequestSchema.parse(input);
      return requestJson(
        fetchFn,
        buildUrl(getSessionReplyPath(validId)),
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify(validInput),
          signal,
        },
        sessionReplyResponseSchema,
      );
    },

    async handoffSession(
      sessionId: string,
      input: SessionHandoffRequest = {},
      signal?: AbortSignal,
    ): Promise<SessionHandoffResponse> {
      const validId = sessionIdSchema.parse(sessionId);
      const validInput = sessionHandoffRequestSchema.parse(input);
      return requestJson(
        fetchFn,
        buildUrl(getSessionHandoffPath(validId)),
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify(validInput),
          signal,
        },
        sessionHandoffResponseSchema,
      );
    },

    async createSession(
      input: CreateSessionRequest,
      signal?: AbortSignal,
    ): Promise<CreateSessionResponse> {
      const validInput = createSessionRequestSchema.parse(input);
      return requestJson(
        fetchFn,
        buildUrl(API_ROUTES.sessions),
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify(validInput),
          signal,
        },
        createSessionResponseSchema,
      );
    },

    seedMockData(signal?: AbortSignal): Promise<DebugMockResponse> {
      return requestJson(
        fetchFn,
        buildUrl(API_ROUTES.debugMock),
        { method: 'POST', signal },
        debugMockResponseSchema,
      );
    },
  };
}

function getDefaultClient(): DaemonApiClient {
  return createDaemonApiClient();
}

/** Fetches the current sessions and approvals snapshot from the daemon. */
export function fetchSessions(
  signal?: AbortSignal,
): Promise<GetSessionsResponse> {
  return getDefaultClient().getSessions(signal);
}

/** Submits a human decision for a pending approval request. */
export function decideApproval(
  approvalId: string,
  input: ApprovalDecideRequest,
  signal?: AbortSignal,
): Promise<ApprovalDecideResponse> {
  return getDefaultClient().decideApproval(approvalId, input, signal);
}

/** Archives a session in the daemon. */
export function archiveSession(
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionArchiveResponse> {
  return getDefaultClient().archiveSession(sessionId, signal);
}

/** Seeds synthetic mock sessions and approvals in the daemon. */
export function seedMockData(signal?: AbortSignal): Promise<DebugMockResponse> {
  return getDefaultClient().seedMockData(signal);
}

/** Fetches git diff and untracked files for a session from the daemon. */
export function fetchSessionDiff(
  sessionId: string,
  options: SessionActionRequestOptions = {},
): Promise<SessionDiffResponse> {
  return createDaemonApiClient({
    baseUrl: options.baseUrl,
    fetch: options.fetch,
  }).getSessionDiff(sessionId, options.signal);
}

/** Sends a quick reply prompt to an active or idle session via the daemon. */
export function postSessionReply(
  sessionId: string,
  request: SessionReplyRequest,
  options: SessionActionRequestOptions = {},
): Promise<SessionReplyResponse> {
  return createDaemonApiClient({
    baseUrl: options.baseUrl,
    fetch: options.fetch,
  }).postSessionReply(sessionId, request, options.signal);
}

/**
 * Generates a handoff summary and spawns a new child session via the daemon.
 */
export function postSessionHandoff(
  sessionId: string,
  request: SessionHandoffRequest = {},
  options: SessionActionRequestOptions = {},
): Promise<SessionHandoffResponse> {
  return createDaemonApiClient({
    baseUrl: options.baseUrl,
    fetch: options.fetch,
  }).handoffSession(sessionId, request, options.signal);
}

/** Launches a new Antigravity CLI session via the daemon. */
export function createSession(
  request: CreateSessionRequest,
  options: SessionActionRequestOptions = {},
): Promise<CreateSessionResponse> {
  return createDaemonApiClient({
    baseUrl: options.baseUrl,
    fetch: options.fetch,
  }).createSession(request, options.signal);
}
