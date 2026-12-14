import { Hono } from 'hono';
import { cors } from 'hono/cors';
import {
  API_ROUTES,
  type ApiErrorResponse,
  type ApprovalDecideResponse,
  type ApprovalWaitResponse,
  type CreateSessionResponse,
  type DebugMockResponse,
  type GetSessionsResponse,
  type IngestStatusResponse,
  type SessionArchiveResponse,
  approvalDecideRequestSchema,
  approvalIdSchema,
  approvalWaitRequestSchema,
  createSessionRequestSchema,
  ingestStatusRequestSchema,
  sessionIdSchema,
} from '@agy-deck/shared';
import {
  ApprovalAbortedError,
  ApprovalQueue,
  ApprovalQueueClosedError,
} from './approval-queue.js';
import { type DaemonStore } from './store.js';
import { isLoopbackOrigin } from './config.js';
import {
  SessionLaunchError,
  type SessionLauncher,
  createSessionLauncher,
} from './session-launcher.js';

/** Optional dependencies for customizing `createApp`. */
export interface CreateAppOptions {
  launchSession?: SessionLauncher;
}

/**
 * Creates the Hono HTTP application wired to the given DaemonStore and
 * ApprovalQueue.
 */
export function createApp(
  store: DaemonStore,
  approvalQueue: ApprovalQueue = new ApprovalQueue({ store }),
  options: CreateAppOptions = {},
): Hono {
  const app = new Hono();
  const launchSession = options.launchSession ?? createSessionLauncher();

  app.use('*', async (c, next) => {
    const origin = c.req.header('origin');
    if (origin !== undefined && !isLoopbackOrigin(origin)) {
      return c.json<ApiErrorResponse>(
        {
          error: 'Forbidden origin',
          code: 'FORBIDDEN',
        },
        403,
      );
    }
    await next();
    return undefined;
  });

  app.use(
    '*',
    cors({
      origin: (origin) => (isLoopbackOrigin(origin) ? origin : undefined),
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Content-Type'],
    }),
  );

  app.get('/health', (c) => c.json({ ok: true }, 200));

  app.post(API_ROUTES.ingestStatus, async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json<ApiErrorResponse>(
        {
          error: 'Invalid JSON request body',
          code: 'INVALID_JSON',
        },
        400,
      );
    }

    const parsed = ingestStatusRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json<ApiErrorResponse>(
        {
          error: 'Invalid status ingestion payload',
          code: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        },
        400,
      );
    }

    const session = store.ingestStatus(parsed.data);
    return c.json<IngestStatusResponse>({ ok: true, session }, 200);
  });

  app.post(API_ROUTES.approvalsWait, async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json<ApiErrorResponse>(
        {
          error: 'Invalid JSON request body',
          code: 'INVALID_JSON',
        },
        400,
      );
    }

    const parsed = approvalWaitRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json<ApiErrorResponse>(
        {
          error: 'Invalid approval wait payload',
          code: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        },
        400,
      );
    }

    const signal = c.req.raw.signal;
    try {
      const response = await approvalQueue.waitForApproval(parsed.data, signal);
      return c.json<ApprovalWaitResponse>(response, 200);
    } catch (error) {
      if (error instanceof ApprovalQueueClosedError) {
        return c.json<ApiErrorResponse>(
          {
            error: error.message,
            code: 'SERVICE_UNAVAILABLE',
          },
          503,
        );
      }
      if (error instanceof ApprovalAbortedError) {
        return c.json<ApiErrorResponse>(
          {
            error: error.message,
            code: 'REQUEST_ABORTED',
          },
          408,
        );
      }
      throw error;
    }
  });

  app.post(API_ROUTES.approvalDecide, async (c) => {
    const parsedId = approvalIdSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) {
      return c.json<ApiErrorResponse>(
        {
          error: 'Approval ID must be a valid UUID',
          code: 'VALIDATION_ERROR',
          details: parsedId.error.flatten(),
        },
        400,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json<ApiErrorResponse>(
        {
          error: 'Invalid JSON request body',
          code: 'INVALID_JSON',
        },
        400,
      );
    }

    const parsedBody = approvalDecideRequestSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return c.json<ApiErrorResponse>(
        {
          error: 'Invalid approval decision payload',
          code: 'VALIDATION_ERROR',
          details: parsedBody.error.flatten(),
        },
        400,
      );
    }

    const id = parsedId.data;
    const result = approvalQueue.decide(id, parsedBody.data);
    if (!result.ok) {
      if (result.reason === 'not_found') {
        return c.json<ApiErrorResponse>(
          {
            error: `Approval "${id}" not found`,
            code: 'NOT_FOUND',
          },
          404,
        );
      }
      return c.json<ApiErrorResponse>(
        {
          error: `Approval "${id}" is already resolved`,
          code: 'CONFLICT',
        },
        409,
      );
    }

    return c.json<ApprovalDecideResponse>(
      { ok: true, approval: result.approval },
      200,
    );
  });

  app.get(API_ROUTES.sessions, (c) =>
    c.json<GetSessionsResponse>(store.getSnapshot(), 200),
  );

  app.post(API_ROUTES.sessions, async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json<ApiErrorResponse>(
        {
          error: 'Invalid JSON request body',
          code: 'INVALID_JSON',
        },
        400,
      );
    }

    const parsed = createSessionRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json<ApiErrorResponse>(
        {
          error: 'Invalid create session payload',
          code: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        },
        400,
      );
    }

    let launched: Awaited<ReturnType<SessionLauncher>>;
    try {
      launched = await launchSession(parsed.data);
    } catch (error) {
      if (error instanceof SessionLaunchError) {
        return c.json<ApiErrorResponse>(
          {
            error: error.message,
            code: error.code,
          },
          error.statusCode,
        );
      }
      throw error;
    }

    const session = store.ingestStatus({
      id: launched.sessionId,
      cwd: launched.cwd,
      title: launched.title,
      status: 'running',
      currentAction: 'Starting session...',
    });

    return c.json<CreateSessionResponse>({ ok: true, session }, 201);
  });

  app.post(API_ROUTES.sessionArchive, (c) => {
    const parsedId = sessionIdSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) {
      return c.json<ApiErrorResponse>(
        {
          error: 'Session ID must not be empty',
          code: 'VALIDATION_ERROR',
        },
        400,
      );
    }

    const id = parsedId.data;
    const session = store.archiveSession(id);
    if (!session) {
      return c.json<ApiErrorResponse>(
        {
          error: `Session "${id}" not found`,
          code: 'NOT_FOUND',
        },
        404,
      );
    }

    return c.json<SessionArchiveResponse>({ ok: true, session }, 200);
  });

  app.post(API_ROUTES.debugMock, (c) =>
    c.json<DebugMockResponse>(store.seedMockData(), 200),
  );

  app.notFound((c) =>
    c.json<ApiErrorResponse>(
      {
        error: 'Not found',
        code: 'NOT_FOUND',
      },
      404,
    ),
  );

  app.onError((error, c) => {
    console.error('[daemon] Unhandled HTTP error:', error);
    return c.json<ApiErrorResponse>(
      {
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      },
      500,
    );
  });

  return app;
}
