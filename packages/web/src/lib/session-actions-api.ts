import {
  type SessionDiffResponse,
  type SessionReplyRequest,
  type SessionReplyResponse,
  apiErrorResponseSchema,
  getSessionDiffPath,
  getSessionReplyPath,
  sessionDiffResponseSchema,
  sessionReplyRequestSchema,
  sessionReplyResponseSchema,
} from '@agy-deck/shared';

/** Options for session action HTTP calls. */
export interface SessionActionRequestOptions {
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
}

/** Error raised when a session diff or quick-reply API call fails. */
export class SessionEndpointError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly isUnavailable: boolean;

  constructor(
    message: string,
    options?: {
      readonly status?: number;
      readonly code?: string;
    },
  ) {
    super(message);
    this.name = 'SessionEndpointError';
    this.status = options?.status;
    this.code = options?.code;
    this.isUnavailable = options?.status === 404 || options?.status === 501;
  }
}

async function parseErrorResponse(response: Response): Promise<never> {
  let message = `Request failed with status ${String(response.status)}`;
  let code: string | undefined;

  try {
    const raw: unknown = await response.json();
    const parsed = apiErrorResponseSchema.safeParse(raw);
    if (parsed.success) {
      message = parsed.data.error;
      code = parsed.data.code;
    }
  } catch {
    // Keep default status message when body is not JSON.
  }

  throw new SessionEndpointError(message, {
    status: response.status,
    code,
  });
}

function buildRequestUrl(baseUrl: string | undefined, path: string): string {
  if (baseUrl === undefined || baseUrl.length === 0) {
    return path;
  }
  return `${baseUrl.replace(/\/+$/, '')}${path}`;
}

/** Fetches git diff and untracked files for a session from the daemon. */
export async function fetchSessionDiff(
  sessionId: string,
  options: SessionActionRequestOptions = {},
): Promise<SessionDiffResponse> {
  const url = buildRequestUrl(options.baseUrl, getSessionDiffPath(sessionId));
  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: options.signal,
  });

  if (!response.ok) {
    return parseErrorResponse(response);
  }

  const raw: unknown = await response.json();
  return sessionDiffResponseSchema.parse(raw);
}

/** Sends a quick reply prompt to an active or idle session via the daemon. */
export async function postSessionReply(
  sessionId: string,
  request: SessionReplyRequest,
  options: SessionActionRequestOptions = {},
): Promise<SessionReplyResponse> {
  const validatedRequest = sessionReplyRequestSchema.parse(request);
  const url = buildRequestUrl(options.baseUrl, getSessionReplyPath(sessionId));

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(validatedRequest),
    signal: options.signal,
  });

  if (!response.ok) {
    return parseErrorResponse(response);
  }

  const raw: unknown = await response.json();
  return sessionReplyResponseSchema.parse(raw);
}
