import { type Context, type Env, Hono, type Input } from 'hono';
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

type ErrorHttpStatus =
  400 | 403 | 404 | 408 | 409 | 413 | 422 | 500 | 502 | 503 | 504;

interface SafeParseSchema<T> {
  safeParse(
    input: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { flatten(): unknown } };
}

type ParseResult<T> = { ok: true; data: T } | { ok: false; response: Response };

function jsonError<E extends Env, P extends string, I extends Input>(
  c: Context<E, P, I>,
  status: ErrorHttpStatus,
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

async function parseJsonBody<
  T,
  E extends Env,
  P extends string,
  I extends Input,
>(
  c: Context<E, P, I>,
  schema: SafeParseSchema<T>,
  validationErrorMessage: string,
  options: { allowEmpty?: boolean } = {},
): Promise<ParseResult<T>> {
  let rawBody: unknown = {};
  if (options.allowEmpty) {
    let rawText: string;
    try {
      rawText = await c.req.text();
    } catch {
      return {
        ok: false,
        response: jsonError(
          c,
          400,
          'Invalid JSON request body',
          'INVALID_JSON',
        ),
      };
    }
    if (rawText.trim().length > 0) {
      try {
        rawBody = JSON.parse(rawText) as unknown;
      } catch {
        return {
          ok: false,
          response: jsonError(
            c,
            400,
            'Invalid JSON request body',
            'INVALID_JSON',
          ),
        };
      }
    }
  } else {
    try {
      rawBody = await c.req.json();
    } catch {
      return {
        ok: false,
        response: jsonError(
          c,
          400,
          'Invalid JSON request body',
          'INVALID_JSON',
        ),
      };
    }
  }

  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      response: jsonError(
        c,
        400,
        validationErrorMessage,
        'VALIDATION_ERROR',
        parsed.error.flatten(),
      ),
    };
  }

  return { ok: true, data: parsed.data };
}

function parseSessionIdParam<E extends Env, P extends string, I extends Input>(
  c: Context<E, P, I>,
): ParseResult<string> {
  const parsedId = sessionIdSchema.safeParse(c.req.param('id'));
  if (!parsedId.success) {
    return {
      ok: false,
      response: jsonError(
        c,
        400,
        'Session ID must not be empty',
        'VALIDATION_ERROR',
      ),
    };
  }
  return { ok: true, data: parsedId.data };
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
  const activeSessionMutations = new Set<string>();

  app.use('*', async (c, next) => {
    const origin = c.req.header('origin');
    if (origin !== undefined && !isLoopbackOrigin(origin)) {
      return jsonError(c, 403, 'Forbidden origin', 'FORBIDDEN');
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
    const body = await parseJsonBody(
      c,
      ingestStatusRequestSchema,
      'Invalid status ingestion payload',
    );
    if (!body.ok) {
      return body.response;
    }

    const session = store.ingestStatus(body.data);
    if (session.status === 'archived') {
      approvalQueue.cancelSessionApprovals(session.id);
    }
    return c.json<IngestStatusResponse>({ ok: true, session }, 200);
  });

  app.post(API_ROUTES.approvalsWait, async (c) => {
    const body = await parseJsonBody(
      c,
      approvalWaitRequestSchema,
      'Invalid approval wait payload',
    );
    if (!body.ok) {
      return body.response;
    }

    const signal = c.req.raw.signal;
    try {
      const response = await approvalQueue.waitForApproval(body.data, signal);
      return c.json<ApprovalWaitResponse>(response, 200);
    } catch (error) {
      if (error instanceof ApprovalQueueClosedError) {
        return jsonError(c, 503, error.message, 'SERVICE_UNAVAILABLE');
      }
      if (error instanceof ApprovalAbortedError) {
        return jsonError(c, 408, error.message, 'REQUEST_ABORTED');
      }
      throw error;
    }
  });

  app.post(API_ROUTES.approvalDecide, async (c) => {
    const parsedId = approvalIdSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) {
      return jsonError(
        c,
        400,
        'Approval ID must be a valid UUID',
        'VALIDATION_ERROR',
        parsedId.error.flatten(),
      );
    }

    const body = await parseJsonBody(
      c,
      approvalDecideRequestSchema,
      'Invalid approval decision payload',
    );
    if (!body.ok) {
      return body.response;
    }

    const id = parsedId.data;
    const result = approvalQueue.decide(id, body.data);
    if (!result.ok) {
      if (result.reason === 'not_found') {
        return jsonError(c, 404, `Approval "${id}" not found`, 'NOT_FOUND');
      }
      return jsonError(
        c,
        409,
        `Approval "${id}" is already resolved`,
        'CONFLICT',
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
    const body = await parseJsonBody(
      c,
      createSessionRequestSchema,
      'Invalid create session payload',
    );
    if (!body.ok) {
      return body.response;
    }

    let launched: Awaited<ReturnType<SessionLauncher>>;
    try {
      launched = await launchSession(body.data);
    } catch (error) {
      if (error instanceof SessionLaunchError) {
        return jsonError(c, error.statusCode, error.message, error.code);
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
    const idResult = parseSessionIdParam(c);
    if (!idResult.ok) {
      return idResult.response;
    }

    const session = store.getSession(idResult.data);
    if (!session) {
      return jsonError(
        c,
        404,
        `Session "${idResult.data}" not found`,
        'SESSION_NOT_FOUND',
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
    const idResult = parseSessionIdParam(c);
    if (!idResult.ok) {
      return idResult.response;
    }

    const body = await parseJsonBody(
      c,
      sessionReplyRequestSchema,
      'Invalid session reply payload',
    );
    if (!body.ok) {
      return body.response;
    }

    const session = store.getSession(idResult.data);
    if (!session) {
      return jsonError(
        c,
        404,
        `Session "${idResult.data}" not found`,
        'SESSION_NOT_FOUND',
      );
    }

    if (session.status === 'archived') {
      return jsonError(
        c,
        409,
        `Session "${session.id}" is archived`,
        'SESSION_ARCHIVED',
      );
    }

    if (activeSessionMutations.has(session.id)) {
      return jsonError(
        c,
        409,
        `Session "${session.id}" already has an active reply or handoff` +
          ' in progress',
        'SESSION_BUSY',
      );
    }

    activeSessionMutations.add(session.id);
    const signal = combineSignals(c.req.raw.signal, options.shutdownSignal);
    try {
      const result = await agyExecutor.reply({
        sessionId: session.id,
        cwd: session.cwd,
        message: body.data.message,
        signal,
      });
      const updated = store.recordSessionReply(session.id, {
        message: body.data.message,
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
    } finally {
      activeSessionMutations.delete(session.id);
    }
  });

  app.post(API_ROUTES.sessionHandoff, async (c) => {
    const idResult = parseSessionIdParam(c);
    if (!idResult.ok) {
      return idResult.response;
    }

    const body = await parseJsonBody(
      c,
      sessionHandoffRequestSchema,
      'Invalid session handoff payload',
      { allowEmpty: true },
    );
    if (!body.ok) {
      return body.response;
    }

    const session = store.getSession(idResult.data);
    if (!session) {
      return jsonError(
        c,
        404,
        `Session "${idResult.data}" not found`,
        'SESSION_NOT_FOUND',
      );
    }

    if (session.status === 'archived') {
      return jsonError(
        c,
        409,
        `Session "${session.id}" is archived`,
        'SESSION_ARCHIVED',
      );
    }

    if (activeSessionMutations.has(session.id)) {
      return jsonError(
        c,
        409,
        `Session "${session.id}" already has an active reply or handoff` +
          ' in progress',
        'SESSION_BUSY',
      );
    }

    activeSessionMutations.add(session.id);
    const signal = combineSignals(c.req.raw.signal, options.shutdownSignal);
    try {
      const result = await agyExecutor.handoff({
        parentSession: session,
        targetCwd: body.data.targetCwd,
        prompt: body.data.prompt,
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
    } finally {
      activeSessionMutations.delete(session.id);
    }
  });

  app.post(API_ROUTES.sessionArchive, (c) => {
    const idResult = parseSessionIdParam(c);
    if (!idResult.ok) {
      return idResult.response;
    }

    const session = store.archiveSession(idResult.data);
    if (!session) {
      return jsonError(
        c,
        404,
        `Session "${idResult.data}" not found`,
        'SESSION_NOT_FOUND',
      );
    }

    approvalQueue.cancelSessionApprovals(session.id);
    return c.json<SessionArchiveResponse>({ ok: true, session }, 200);
  });

  app.post(API_ROUTES.debugMock, (c) =>
    c.json<DebugMockResponse>(store.seedMockData(), 200),
  );

  app.notFound((c) => jsonError(c, 404, 'Not found', 'NOT_FOUND'));

  app.onError((error, c) => {
    console.error('[daemon] Unhandled HTTP error:', error);
    return jsonError(c, 500, 'Internal server error', 'INTERNAL_ERROR');
  });

  return app;
}
