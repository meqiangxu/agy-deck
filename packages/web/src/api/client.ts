import {
  API_ROUTES,
  type ApprovalDecideRequest,
  type ApprovalDecideResponse,
  type GetSessionsResponse,
  type SessionArchiveResponse,
  apiErrorResponseSchema,
  approvalDecideResponseSchema,
  getApprovalDecidePath,
  getDaemonBaseUrl,
  getSessionArchivePath,
  getSessionsResponseSchema,
  sessionArchiveResponseSchema,
} from '@agy-deck/shared';

/** Error thrown when a daemon HTTP API request fails. */
export class ApiClientError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    if (code !== undefined) {
      this.code = code;
    }
  }
}

function buildUrl(baseUrl: string, path: string): string {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  return `${normalizedBase}${path}`;
}

async function parseJsonResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function throwApiError(response: Response): Promise<never> {
  const body = await parseJsonResponse(response);
  const parsed = apiErrorResponseSchema.safeParse(body);
  if (parsed.success) {
    throw new ApiClientError(
      parsed.data.error,
      response.status,
      parsed.data.code,
    );
  }
  const fallback =
    response.statusText.trim().length > 0
      ? `HTTP ${String(response.status)}: ${response.statusText}`
      : `HTTP ${String(response.status)}`;
  throw new ApiClientError(fallback, response.status);
}

/** Fetches the full sessions and approvals snapshot from the daemon. */
export async function fetchSessions(
  baseUrl = getDaemonBaseUrl(),
): Promise<GetSessionsResponse> {
  const response = await fetch(buildUrl(baseUrl, API_ROUTES.sessions), {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    return throwApiError(response);
  }
  const body = await parseJsonResponse(response);
  return getSessionsResponseSchema.parse(body);
}

/** Submits an approval decision (allow or deny) to the daemon. */
export async function decideApproval(
  id: string,
  payload: ApprovalDecideRequest,
  baseUrl = getDaemonBaseUrl(),
): Promise<ApprovalDecideResponse> {
  const response = await fetch(buildUrl(baseUrl, getApprovalDecidePath(id)), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    return throwApiError(response);
  }
  const body = await parseJsonResponse(response);
  return approvalDecideResponseSchema.parse(body);
}

/** Archives a session via POST /api/sessions/:id/archive. */
export async function archiveSession(
  id: string,
  baseUrl = getDaemonBaseUrl(),
): Promise<SessionArchiveResponse> {
  const response = await fetch(buildUrl(baseUrl, getSessionArchivePath(id)), {
    method: 'POST',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    return throwApiError(response);
  }
  const body = await parseJsonResponse(response);
  return sessionArchiveResponseSchema.parse(body);
}
