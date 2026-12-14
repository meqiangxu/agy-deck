import { Hono } from 'hono';
import { cors } from 'hono/cors';
import {
  API_ROUTES,
  type ApiErrorResponse,
  type DebugMockResponse,
  type GetSessionsResponse,
  type IngestStatusResponse,
  type SessionArchiveResponse,
  ingestStatusRequestSchema,
  sessionIdSchema,
} from '@agy-deck/shared';
import { type DaemonStore } from './store.js';
import { isLoopbackOrigin } from './config.js';

/** Creates the Hono HTTP application wired to the given DaemonStore. */
export function createApp(store: DaemonStore): Hono {
  const app = new Hono();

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

  app.get(API_ROUTES.sessions, (c) =>
    c.json<GetSessionsResponse>(store.getSnapshot(), 200),
  );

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
