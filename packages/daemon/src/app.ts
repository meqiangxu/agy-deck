import { type Context, Hono } from 'hono';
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
  type SessionDiffResponse,
  type SessionHandoffResponse,
  type SessionReplyResponse,
  approvalDecideRequestSchema,
  approvalIdSchema,
  approvalWaitRequestSchema,
  createSessionRequestSchema,
  ingestStatusRequestSchema,
  sessionHandoffRequestSchema,
  sessionIdSchema,
  sessionReplyRequestSchema,
} from '@agy-deck/shared';
import { AgyExecutor, AgyExecutorError } from './agy-executor.js';
import {
  ApprovalAbortedError,
  ApprovalQueue,
  ApprovalQueueClosedError,
} from './approval-queue.js';
import { type CommandRunner } from './command-runner.js';
import { isLoopbackOrigin } from './config.js';
import { GitDiffError, GitDiffExecutor } from './git-diff.js';
import {
  SessionLaunchError,
  type SessionLauncher,
  createSessionLauncher,
} from './session-launcher.js';
import { type DaemonStore } from './store.js';

/** Optional dependencies and lifecycle hooks for `createApp`. */
export interface CreateAppOptions {
  agyBin?: string;
  launchSession?: SessionLauncher;
  gitDiffExecutor?: GitDiffExecutor;
  agyExecutor?: AgyExecutor;
  commandRunner?: CommandRunner;
  shutdownSignal?: AbortSignal;
}

function combineSignals(
  reqSignal?: AbortSignal,
  shutdownSignal?: AbortSignal,
): AbortSignal | undefined {
  if (reqSignal && shutdownSignal) {
    return AbortSignal.any([reqSignal, shutdownSignal]);
  }
  return reqSignal ?? shutdownSignal;
}

function mapGitDiffErrorToStatus(
  code: GitDiffError['code'],
): 408 | 413 | 422 | 502 | 504 {
  switch (code) {
    case 'INVALID_CWD':
    case 'NOT_A_GIT_REPO':
      return 422;
    case 'REQUEST_ABORTED':
      return 408;
    case 'COMMAND_TIMEOUT':
      return 504;
    case 'DIFF_TOO_LARGE':
      return 413;
    case 'GIT_EXEC_ERROR':
      return 502;
  }
}

function mapAgyErrorToStatus(
  code: AgyExecutorError['code'],
): 408 | 422 | 502 | 503 | 504 {
  switch (code) {
    case 'INVALID_CWD':
      return 422;
    case 'REQUEST_ABORTED':
      return 408;
    case 'COMMAND_TIMEOUT':
      return 504;
    case 'AGY_NOT_FOUND':
      return 503;
    case 'OUTPUT_TOO_LARGE':
    case 'AGY_EXEC_ERROR':
    case 'INVALID_HANDOFF_OUTPUT':
      return 502;
  }
}

function jsonError(
  c: Context,
  status: 400 | 404 | 408 | 413 | 422 | 502 | 503 | 504,
  error: string,
  code: string,
  details?: unknown,
): Response {
  const payload: ApiErrorResponse = { error, code };
  if (details !== undefined) {
    payload.details = details;
  }
  return c.json<ApiErrorResponse>(payload, status);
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
  const launchSession =
    options.launchSession ?? createSessionLauncher({ agyBin: options.agyBin });
  const gitDiffExecutor =
    options.gitDiffExecutor ??
    new GitDiffExecutor({ commandRunner: options.commandRunner });
  const agyExecutor =
    options.agyExecutor ??
    new AgyExecutor({
      agyBin: options.agyBin,
      commandRunner: options.commandRunner,
      launchSession,
    });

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

  app.get(API_ROUTES.sessionDiff, async (c) => {
    const parsedId = sessionIdSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) {
      return jsonError(
        c,
        400,
        parsedId.error.issues[0]?.message ?? 'Invalid session ID',
        'VALIDATION_ERROR',
      );
    }

    const session = store.getSession(parsedId.data);
    if (!session) {
      return jsonError(
        c,
        404,
        `Session "${parsedId.data}" not found`,
        'NOT_FOUND',
      );
    }

    const signal = combineSignals(c.req.raw.signal, options.shutdownSignal);
    try {
      const diff = await gitDiffExecutor.getSessionDiff(
        session.id,
        session.cwd,
        { signal },
      );
      return c.json<SessionDiffResponse>(diff, 200);
    } catch (error) {
      if (error instanceof GitDiffError) {
        return jsonError(
          c,
          mapGitDiffErrorToStatus(error.code),
          error.message,
          error.code,
        );
      }
      throw error;
    }
  });

  app.post(API_ROUTES.sessionReply, async (c) => {
    const parsedId = sessionIdSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) {
      return jsonError(
        c,
        400,
        parsedId.error.issues[0]?.message ?? 'Invalid session ID',
        'VALIDATION_ERROR',
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return jsonError(c, 400, 'Invalid JSON request body', 'INVALID_JSON');
    }

    const parsedBody = sessionReplyRequestSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return jsonError(
        c,
        400,
        'Invalid session reply payload',
        'VALIDATION_ERROR',
        parsedBody.error.flatten(),
      );
    }

    const session = store.getSession(parsedId.data);
    if (!session) {
      return jsonError(
        c,
        404,
        `Session "${parsedId.data}" not found`,
        'NOT_FOUND',
      );
    }

    const signal = combineSignals(c.req.raw.signal, options.shutdownSignal);
    try {
      const result = await agyExecutor.reply({
        sessionId: session.id,
        cwd: session.cwd,
        message: parsedBody.data.message,
        signal,
      });
      const updated = store.recordSessionReply(session.id, {
        message: parsedBody.data.message,
        output: result.output,
      });
      const response: SessionReplyResponse = {
        ok: true,
        sessionId: session.id,
        repliedAt: updated?.updatedAt ?? Date.now(),
      };
      if (result.output !== undefined) {
        response.output = result.output;
      }
      return c.json<SessionReplyResponse>(response, 200);
    } catch (error) {
      if (error instanceof AgyExecutorError) {
        return jsonError(
          c,
          mapAgyErrorToStatus(error.code),
          error.message,
          error.code,
        );
      }
      throw error;
    }
  });

  app.post(API_ROUTES.sessionHandoff, async (c) => {
    const parsedId = sessionIdSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) {
      return jsonError(
        c,
        400,
        parsedId.error.issues[0]?.message ?? 'Invalid session ID',
        'VALIDATION_ERROR',
      );
    }

    let rawBody: unknown = {};
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      try {
        rawBody = JSON.parse(rawText) as unknown;
      } catch {
        return jsonError(c, 400, 'Invalid JSON request body', 'INVALID_JSON');
      }
    }

    const parsedBody = sessionHandoffRequestSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return jsonError(
        c,
        400,
        'Invalid session handoff payload',
        'VALIDATION_ERROR',
        parsedBody.error.flatten(),
      );
    }

    const session = store.getSession(parsedId.data);
    if (!session) {
      return jsonError(
        c,
        404,
        `Session "${parsedId.data}" not found`,
        'NOT_FOUND',
      );
    }

    const signal = combineSignals(c.req.raw.signal, options.shutdownSignal);
    try {
      const result = await agyExecutor.handoff({
        parentSession: session,
        targetCwd: parsedBody.data.targetCwd,
        prompt: parsedBody.data.prompt,
        signal,
      });
      const childSession = store.createHandoffChildSession({
        id: result.childSessionId,
        parentSessionId: session.id,
        cwd: result.targetCwd,
        summary: result.summary,
      });
      return c.json<SessionHandoffResponse>(
        {
          ok: true,
          parentSessionId: session.id,
          childSession,
          summary: result.summary,
        },
        200,
      );
    } catch (error) {
      if (error instanceof AgyExecutorError) {
        return jsonError(
          c,
          mapAgyErrorToStatus(error.code),
          error.message,
          error.code,
        );
      }
      throw error;
    }
  });

  app.post(API_ROUTES.sessionArchive, (c) => {
    const parsedId = sessionIdSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) {
      return c.json<ApiErrorResponse>(
        {
          error: parsedId.error.issues[0]?.message ?? 'Invalid session ID',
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
