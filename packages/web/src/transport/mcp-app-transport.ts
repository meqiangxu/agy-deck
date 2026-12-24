import {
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
  approvalDecideRequestSchema,
  approvalDecideResponseSchema,
  approvalIdSchema,
  createSessionRequestSchema,
  createSessionResponseSchema,
  debugMockResponseSchema,
  getSessionsResponseSchema,
  sessionArchiveResponseSchema,
  sessionDiffResponseSchema,
  sessionHandoffRequestSchema,
  sessionHandoffResponseSchema,
  sessionIdSchema,
  sessionReplyRequestSchema,
  sessionReplyResponseSchema,
} from '@agy-deck/shared';
import {
  App,
  type McpUiHostCapabilities,
  type McpUiHostContext,
  type McpUiHostContextChangedNotification,
  type McpUiToolCancelledNotification,
  type McpUiToolInputNotification,
  type McpUiToolResultNotification,
  type StandardSchemaV1,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { DaemonApiError } from '../api/client.js';
import {
  type ConnectionStatus,
  type DashboardView,
} from '../store/dashboard-store.js';
import {
  type DashboardTransport,
  type TransportHostCapabilities,
  type TransportNavigationHint,
  type TransportSubscribeHandlers,
  type TransportSubscribeOptions,
} from './types.js';

// Allow the daemon's 120s command timeout plus host and launch overhead.
const CLI_TOOL_TIMEOUT_MS = 150_000;
const DEFAULT_POLL_INTERVAL_MS = 1_500;
const INITIAL_CONNECT_RETRY_MS = 1_000;
const MAX_CONNECT_RETRY_MS = 30_000;
const TOGGLE_AUX_PANE_METHOD = 'com.google.antigravity/toggle-aux-pane';
const JSON_RPC_METHOD_NOT_FOUND = -32601;

const VALID_VIEWS = new Set<DashboardView>([
  'mission-control',
  'review-inbox',
  'repos-worktrees',
]);

interface SchemaParser<T> {
  safeParse(
    input: unknown,
  ):
    { success: true; data: T } | { success: false; error: { message: string } };
}

interface ToolCallContentBlock {
  readonly type: string;
  readonly text?: string;
}

interface ToolCallResultLike {
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
  readonly content?: readonly ToolCallContentBlock[];
}

interface ToggleAuxPaneResult {
  readonly isError?: boolean;
}

const toggleAuxPaneResultSchema: StandardSchemaV1<ToggleAuxPaneResult> = {
  '~standard': {
    version: 1,
    vendor: 'agy-deck',
    validate(value: unknown) {
      if (typeof value !== 'object' || value === null) {
        return { value: {} };
      }
      const record = value as Record<string, unknown>;
      return {
        value: {
          ...(typeof record.isError === 'boolean'
            ? { isError: record.isError }
            : {}),
        },
      };
    },
  },
};

/** Minimal document subset used for visibility-aware polling. */
export type VisibilityDocumentLike = Pick<
  Document,
  'hidden' | 'addEventListener' | 'removeEventListener'
>;

/** Minimal MCP Apps SDK interface for deterministic unit testing. */
export interface McpAppLike {
  ontoolinput:
    ((params: McpUiToolInputNotification['params']) => void) | undefined;
  ontoolresult:
    ((params: McpUiToolResultNotification['params']) => void) | undefined;
  ontoolcancelled:
    ((params: McpUiToolCancelledNotification['params']) => void) | undefined;
  onhostcontextchanged:
    | ((params: McpUiHostContextChangedNotification['params']) => void)
    | undefined;
  connect(): Promise<void>;
  getHostContext(): McpUiHostContext | undefined;
  getHostCapabilities(): McpUiHostCapabilities | undefined;
  callServerTool(
    params: {
      name: string;
      arguments?: Record<string, unknown>;
    },
    options?: { signal?: AbortSignal; timeout?: number },
  ): Promise<ToolCallResultLike>;
  request<T extends StandardSchemaV1>(
    request: { method: string; params?: Record<string, unknown> },
    resultSchema: T,
  ): Promise<StandardSchemaV1.InferOutput<T>>;
}

/** Configuration options for {@link McpAppTransport}. */
export interface McpAppTransportOptions {
  readonly app?: McpAppLike;
  readonly pollIntervalMs?: number;
  readonly applyTheme?: typeof applyDocumentTheme;
  readonly applyStyles?: typeof applyHostStyleVariables;
  readonly documentRef?: VisibilityDocumentLike;
}

function createDefaultMcpApp(): McpAppLike {
  return new App({ name: 'agy-deck Mission Control', version: '0.1.0' }, {});
}

function getDefaultDocumentRef(): VisibilityDocumentLike | undefined {
  return typeof document !== 'undefined' ? document : undefined;
}

function createAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractTextFromContent(
  content: readonly ToolCallContentBlock[] | undefined,
): string | undefined {
  if (content === undefined) {
    return undefined;
  }
  const texts: string[] = [];
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    }
  }
  return texts.length > 0 ? texts.join('\n') : undefined;
}

function parseNavigationHint(
  value: unknown,
): TransportNavigationHint | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const rawView = value.view;
  const rawSessionId = value.sessionId;
  const view =
    typeof rawView === 'string' && VALID_VIEWS.has(rawView as DashboardView)
      ? (rawView as DashboardView)
      : undefined;
  const sessionId =
    typeof rawSessionId === 'string' && rawSessionId.trim().length > 0
      ? rawSessionId.trim()
      : undefined;
  if (view === undefined && sessionId === undefined) {
    return undefined;
  }
  return {
    ...(view !== undefined ? { view } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
}

function inferStatusFromCode(code: string | undefined): number {
  switch (code) {
    case 'SESSION_NOT_FOUND':
    case 'NOT_FOUND':
    case 'APPROVAL_NOT_FOUND':
    case 'ROUTE_NOT_FOUND':
      return 404;
    case 'CONFLICT':
    case 'APPROVAL_ALREADY_RESOLVED':
      return 409;
    case 'INVALID_REQUEST':
    case 'VALIDATION_ERROR':
      return 400;
    case undefined:
    default:
      return 500;
  }
}

function extractJsonRpcCode(error: unknown): number | undefined {
  if (isRecord(error) && typeof error.code === 'number') {
    return error.code;
  }
  return undefined;
}

function mapToolErrorResult(result: ToolCallResultLike): DaemonApiError {
  let payload: unknown = result.structuredContent;
  const text = extractTextFromContent(result.content);
  if (payload === undefined && text !== undefined) {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      return new DaemonApiError(text, 500);
    }
  }

  if (isRecord(payload)) {
    const code = typeof payload.code === 'string' ? payload.code : undefined;
    const message =
      typeof payload.error === 'string' && payload.error.trim().length > 0
        ? payload.error
        : typeof payload.message === 'string' &&
            payload.message.trim().length > 0
          ? payload.message
          : (text ?? 'MCP tool returned an error.');
    const status =
      typeof payload.status === 'number' &&
      payload.status >= 100 &&
      payload.status <= 599
        ? payload.status
        : inferStatusFromCode(code);
    return new DaemonApiError(message, status, code, payload.details);
  }

  return new DaemonApiError(text ?? 'MCP tool returned an error.', 500);
}

function normalizeThrownError(error: unknown): Error {
  if (isAbortError(error) || error instanceof DaemonApiError) {
    return error as Error;
  }
  const rpcCode = extractJsonRpcCode(error);
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message
      : 'MCP tool call failed.';
  if (rpcCode === JSON_RPC_METHOD_NOT_FOUND) {
    return new DaemonApiError(message, 501, 'ROUTE_NOT_FOUND');
  }
  return new DaemonApiError(message, 500);
}

function normalizeCapabilities(
  raw: McpUiHostCapabilities | undefined,
): TransportHostCapabilities {
  return {
    serverTools: Boolean(raw?.serverTools),
    message: Boolean(raw?.message),
    updateModelContext: Boolean(raw?.updateModelContext),
    openLinks: Boolean(raw?.openLinks),
  };
}

function encodeUriPathSegments(pathname: string): string {
  return pathname
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Converts an absolute POSIX or Windows path into a `file://` URI.
 * Existing `file://` URIs are passed through. Relative or empty paths return
 * `null`.
 */
export function toFileUri(filePath: string): string | null {
  const trimmed = filePath.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith('file://')) {
    return trimmed;
  }
  if (trimmed.startsWith('/')) {
    return `file://${encodeUriPathSegments(trimmed)}`;
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const normalized = trimmed.replaceAll('\\', '/');
    const drive = normalized.slice(0, 2);
    const rest = normalized.slice(2);
    return `file:///${drive}${encodeUriPathSegments(rest)}`;
  }
  return null;
}

/**
 * Embedded MCP Apps transport backed by `@modelcontextprotocol/ext-apps`.
 * Uses `app.callServerTool` for RPCs and single-flight visibility-aware
 * polling of `app_get_state` for live updates.
 */
export class McpAppTransport implements DashboardTransport {
  readonly mode = 'mcp-app' as const;

  private readonly app: McpAppLike;
  private readonly pollIntervalMs: number;
  private readonly applyTheme: typeof applyDocumentTheme;
  private readonly applyStyles: typeof applyHostStyleVariables;
  private readonly documentRef: VisibilityDocumentLike | undefined;

  private connectPromise: Promise<void> | null = null;
  private connectRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private connectRetryAttempt = 0;
  private connectionStatus: ConnectionStatus = 'disconnected';
  private capabilities: TransportHostCapabilities =
    normalizeCapabilities(undefined);
  private auxPaneUnsupported = false;

  private activeHandlers: TransportSubscribeHandlers | null = null;
  private subscriptionToken = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private stateRead: Promise<GetSessionsResponse> | null = null;
  private stateRevision = 0;
  private lastSnapshotFingerprint: string | null = null;
  private pendingSnapshot: GetSessionsResponse | null = null;
  private inputHint: TransportNavigationHint | undefined;
  private inputTargetMissing = false;
  private pendingResultTarget: TransportNavigationHint | undefined;
  private bootstrapSuperseded = false;
  private pendingLaunchId: string | undefined;
  private pendingNavHint: TransportNavigationHint | null = null;
  private visibilityListener: (() => void) | null = null;

  constructor(options: McpAppTransportOptions = {}) {
    this.app = options.app ?? createDefaultMcpApp();
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.applyTheme = options.applyTheme ?? applyDocumentTheme;
    this.applyStyles = options.applyStyles ?? applyHostStyleVariables;
    this.documentRef = options.documentRef ?? getDefaultDocumentRef();

    // Register all host notifications BEFORE app.connect() can be called.
    this.registerHostHandlers();
  }

  /**
   * Connects to the MCP App host (idempotent single-flight).
   * Applies initial host theme/variables and caches host capabilities.
   */
  connect(): Promise<void> {
    if (this.connectPromise !== null) {
      return this.connectPromise;
    }

    this.clearConnectRetryTimer();
    this.setStatus('connecting');
    const promise = (async () => {
      try {
        await this.app.connect();
        this.connectRetryAttempt = 0;
        this.applyHostContext(this.app.getHostContext());
        this.capabilities = normalizeCapabilities(
          this.app.getHostCapabilities(),
        );
        this.setStatus('connected');
      } catch (error) {
        this.connectPromise = null;
        this.setStatus('disconnected');
        const message =
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : 'Failed to connect to MCP App host.';
        this.activeHandlers?.onError?.(message);
        throw error;
      }
    })();

    this.connectPromise = promise;
    return promise;
  }

  getHostCapabilities(): TransportHostCapabilities {
    const liveCaps = this.app.getHostCapabilities();
    if (liveCaps !== undefined) {
      this.capabilities = normalizeCapabilities(liveCaps);
    }
    return this.capabilities;
  }

  canOpenFileInHost(): boolean {
    return !this.auxPaneUnsupported;
  }

  async openFileInHost(filePath: string): Promise<boolean> {
    const uri = toFileUri(filePath);
    if (uri === null) {
      return false;
    }
    try {
      const result = await this.app.request(
        {
          method: TOGGLE_AUX_PANE_METHOD,
          params: {
            tabType: 'fileView',
            uri,
          },
        },
        toggleAuxPaneResultSchema,
      );
      if (result.isError === true) {
        this.auxPaneUnsupported = true;
        this.activeHandlers?.onError?.(
          'Unable to open file in host side pane.',
        );
        return false;
      }
      return true;
    } catch (error) {
      if (extractJsonRpcCode(error) === JSON_RPC_METHOD_NOT_FOUND) {
        this.auxPaneUnsupported = true;
        return false;
      }
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : 'Failed to open file in host side pane.';
      if (this.activeHandlers?.onError !== undefined) {
        this.activeHandlers.onError(message);
      } else {
        console.warn('[McpAppTransport] openFileInHost failed:', message);
      }
      return false;
    }
  }

  async getSessions(signal?: AbortSignal): Promise<GetSessionsResponse> {
    // A conflict refresh needs a fresh read after any pending poll.
    this.invalidatePoll();
    while (this.stateRead !== null) {
      await this.stateRead.catch(() => undefined);
    }
    return this.readState(signal);
  }

  private readState(signal?: AbortSignal): Promise<GetSessionsResponse> {
    const read = this.callTool(
      'app_get_state',
      {},
      getSessionsResponseSchema,
      signal,
    );
    this.stateRead = read;
    const release = () => {
      this.stateRead = null;
    };
    void read.then(release, release);
    return read;
  }

  private invalidatePoll(): void {
    this.stateRevision += 1;
    this.lastSnapshotFingerprint = null;
  }

  decideApproval(
    approvalId: string,
    input: ApprovalDecideRequest,
    signal?: AbortSignal,
  ): Promise<ApprovalDecideResponse> {
    const validId = approvalIdSchema.parse(approvalId);
    const validInput = approvalDecideRequestSchema.parse(input);
    return this.callTool(
      'app_decide_approval',
      { approvalId: validId, ...validInput },
      approvalDecideResponseSchema,
      signal,
    );
  }

  archiveSession(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SessionArchiveResponse> {
    const validId = sessionIdSchema.parse(sessionId);
    return this.callTool(
      'app_archive_session',
      { sessionId: validId },
      sessionArchiveResponseSchema,
      signal,
    );
  }

  getSessionDiff(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SessionDiffResponse> {
    const validId = sessionIdSchema.parse(sessionId);
    return this.callTool(
      'app_get_session_diff',
      { sessionId: validId },
      sessionDiffResponseSchema,
      signal,
    );
  }

  postSessionReply(
    sessionId: string,
    input: SessionReplyRequest,
    signal?: AbortSignal,
  ): Promise<SessionReplyResponse> {
    const validId = sessionIdSchema.parse(sessionId);
    const validInput = sessionReplyRequestSchema.parse(input);
    return this.callTool(
      'app_reply_session',
      { sessionId: validId, ...validInput },
      sessionReplyResponseSchema,
      signal,
    );
  }

  handoffSession(
    sessionId: string,
    input: SessionHandoffRequest = {},
    signal?: AbortSignal,
  ): Promise<SessionHandoffResponse> {
    const validId = sessionIdSchema.parse(sessionId);
    const validInput = sessionHandoffRequestSchema.parse(input);
    return this.callTool(
      'app_handoff_session',
      { sessionId: validId, ...validInput },
      sessionHandoffResponseSchema,
      signal,
    );
  }

  async createSession(
    input: CreateSessionRequest,
    signal?: AbortSignal,
  ): Promise<CreateSessionResponse> {
    const validInput = createSessionRequestSchema.parse(input);
    const result = await this.callTool(
      'app_launch_session',
      { ...validInput },
      createSessionResponseSchema,
      signal,
    );
    // A host snapshot that already includes the new session can still be
    // used. After multiple writes, reconcile from polling instead.
    this.pendingLaunchId = result.session.id;
    return result;
  }

  seedMockData(signal?: AbortSignal): Promise<DebugMockResponse> {
    return this.callTool('app_seed_mock', {}, debugMockResponseSchema, signal);
  }

  subscribe(
    handlers: TransportSubscribeHandlers,
    _options?: TransportSubscribeOptions,
  ): () => void {
    this.cleanupActiveSubscription();

    this.subscriptionToken += 1;
    const token = this.subscriptionToken;
    this.activeHandlers = handlers;
    this.lastSnapshotFingerprint = null;
    handlers.onStatusChange(this.connectionStatus);

    if (this.pendingSnapshot !== null) {
      const snapshot = this.pendingSnapshot;
      this.pendingSnapshot = null;
      this.emitSnapshot(snapshot, true);
    }

    if (this.pendingNavHint !== null) {
      const hint = this.pendingNavHint;
      this.pendingNavHint = null;
      handlers.onNavigate?.(hint);
    }

    if (this.documentRef !== undefined) {
      const onVisibilityChange = (): void => {
        if (token !== this.subscriptionToken) {
          return;
        }
        if (this.documentRef?.hidden === true) {
          this.clearPollTimer();
          this.clearConnectRetryTimer();
          return;
        }
        this.clearPollTimer();
        if (this.connectionStatus !== 'connected') {
          this.attemptConnectAndPoll(token);
          return;
        }
        void this.runPoll(token);
      };
      this.visibilityListener = onVisibilityChange;
      this.documentRef.addEventListener('visibilitychange', onVisibilityChange);
    }

    if (this.connectionStatus === 'connected') {
      if (this.documentRef?.hidden !== true) {
        void this.runPoll(token);
      }
    } else {
      this.attemptConnectAndPoll(token);
    }

    return () => {
      if (token !== this.subscriptionToken) {
        return;
      }
      this.cleanupActiveSubscription();
    };
  }

  private attemptConnectAndPoll(token: number): void {
    this.clearConnectRetryTimer();
    void this.connect()
      .then(() => {
        if (token !== this.subscriptionToken) {
          return;
        }
        if (this.documentRef?.hidden !== true) {
          void this.runPoll(token);
        }
      })
      .catch(() => {
        if (
          token !== this.subscriptionToken ||
          this.documentRef?.hidden === true
        ) {
          return;
        }
        this.scheduleConnectRetry(token);
      });
  }

  private scheduleConnectRetry(token: number): void {
    if (
      token !== this.subscriptionToken ||
      this.connectRetryTimer !== null ||
      this.documentRef?.hidden === true
    ) {
      return;
    }
    const delayMs = Math.min(
      MAX_CONNECT_RETRY_MS,
      INITIAL_CONNECT_RETRY_MS * Math.pow(2, this.connectRetryAttempt),
    );
    this.connectRetryAttempt += 1;
    this.connectRetryTimer = setTimeout(() => {
      this.connectRetryTimer = null;
      if (
        token === this.subscriptionToken &&
        this.connectionStatus !== 'connected'
      ) {
        this.attemptConnectAndPoll(token);
      }
    }, delayMs);
  }

  private clearConnectRetryTimer(): void {
    if (this.connectRetryTimer !== null) {
      clearTimeout(this.connectRetryTimer);
      this.connectRetryTimer = null;
    }
  }

  private emitSnapshot(snapshot: GetSessionsResponse, force: boolean): void {
    const handlers = this.activeHandlers;
    if (handlers === null) {
      return;
    }
    const pending = force ? undefined : this.pendingResultTarget;
    if (!force) {
      this.pendingResultTarget = undefined;
    }
    const fingerprint = JSON.stringify(snapshot);
    if (!force && fingerprint === this.lastSnapshotFingerprint) {
      return;
    }
    this.lastSnapshotFingerprint = fingerprint;
    // The host can bound its initial result. The first full state read
    // settles an omitted target, unless the user has moved on.
    if (pending) {
      if (
        handlers.isNavigationCurrent?.() !== false &&
        snapshot.sessions.some((s) => s.id === pending.sessionId)
      ) {
        this.emitNavigationHint(pending);
      }
    }
    const input = this.inputHint;
    const target = input?.sessionId;
    if (input && target !== undefined && !this.bootstrapSuperseded) {
      const missing = !snapshot.sessions.some((s) => s.id === target);
      if (
        this.inputTargetMissing &&
        !missing &&
        handlers.isNavigationCurrent?.() !== false
      ) {
        this.emitNavigationHint(input);
      }
      this.inputTargetMissing = missing;
    }
    if (handlers.onSnapshot !== undefined) {
      handlers.onSnapshot(snapshot);
    } else {
      handlers.onEvent({ type: 'INIT_STATE', payload: snapshot });
    }
  }

  private registerHostHandlers(): void {
    this.app.ontoolinput = (params) => {
      this.pendingResultTarget = undefined;
      this.bootstrapSuperseded = false;
      this.pendingLaunchId = undefined;
      this.inputTargetMissing = false;
      const hint = parseNavigationHint(params.arguments);
      this.inputHint = hint;
      if (hint !== undefined) {
        this.emitNavigationHint(hint);
      }
    };

    this.app.ontoolresult = (result) => {
      const input = this.inputHint;
      this.inputHint = undefined;
      if (result.isError === true) {
        const error = mapToolErrorResult(result);
        this.activeHandlers?.onError?.(error.message);
        return;
      }
      // A result can arrive after a user action completed against polled
      // state. Keep that state and let the next poll reconcile it.
      const parsed = getSessionsResponseSchema.safeParse(
        result.structuredContent,
      );
      const launchId = this.pendingLaunchId;
      if (
        this.bootstrapSuperseded ||
        (launchId !== undefined &&
          parsed.success &&
          !parsed.data.sessions.some((session) => session.id === launchId))
      ) {
        return;
      }
      const hint = parseNavigationHint(result.structuredContent);
      if (!input || this.activeHandlers?.isNavigationCurrent?.() !== false) {
        const merged = hint ? { ...input, ...hint } : input;
        if (merged && (hint || this.inputTargetMissing)) {
          this.emitNavigationHint(merged);
        }
        if (
          merged?.sessionId &&
          parsed.success &&
          !parsed.data.sessions.some((s) => s.id === merged.sessionId)
        ) {
          this.pendingResultTarget = merged;
        }
      }
      if (parsed.success) {
        this.invalidatePoll();
        if (this.activeHandlers !== null) {
          this.emitSnapshot(parsed.data, true);
        } else {
          this.pendingSnapshot = parsed.data;
        }
      }
    };

    this.app.ontoolcancelled = (params) => {
      this.inputHint = undefined;
      this.pendingResultTarget = undefined;
      if (
        typeof params.reason === 'string' &&
        params.reason.trim().length > 0
      ) {
        this.activeHandlers?.onError?.(`Tool cancelled: ${params.reason}`);
      }
    };

    this.app.onhostcontextchanged = (ctx) => {
      this.applyHostContext(ctx);
    };
  }

  private applyHostContext(ctx: McpUiHostContext | undefined): void {
    if (ctx === undefined) {
      return;
    }
    if (ctx.theme !== undefined) {
      this.applyTheme(ctx.theme);
    }
    if (ctx.styles?.variables !== undefined) {
      this.applyStyles(ctx.styles.variables);
    }
  }

  private emitNavigationHint(hint: TransportNavigationHint): void {
    if (this.activeHandlers !== null) {
      this.activeHandlers.onNavigate?.(hint);
    } else {
      this.pendingNavHint = hint;
    }
  }

  private setStatus(status: ConnectionStatus): void {
    this.connectionStatus = status;
    this.activeHandlers?.onStatusChange(status);
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private cleanupActiveSubscription(): void {
    this.subscriptionToken += 1;
    this.clearPollTimer();
    this.clearConnectRetryTimer();
    if (this.documentRef !== undefined && this.visibilityListener !== null) {
      this.documentRef.removeEventListener(
        'visibilitychange',
        this.visibilityListener,
      );
      this.visibilityListener = null;
    }
    this.activeHandlers = null;
  }

  private isConnected(): boolean {
    return this.connectionStatus === 'connected';
  }

  private isCurrentToken(token: number): boolean {
    return token === this.subscriptionToken;
  }

  private isDocumentHidden(): boolean {
    return this.documentRef?.hidden === true;
  }

  private scheduleNextPoll(token: number): void {
    if (
      !this.isCurrentToken(token) ||
      this.pollTimer !== null ||
      !this.isConnected() ||
      this.isDocumentHidden()
    ) {
      return;
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.runPoll(token);
    }, this.pollIntervalMs);
  }

  private async runPoll(token: number): Promise<void> {
    if (
      !this.isCurrentToken(token) ||
      !this.isConnected() ||
      this.isDocumentHidden()
    ) {
      return;
    }

    if (this.stateRead !== null) {
      this.scheduleNextPoll(token);
      return;
    }

    const revision = this.stateRevision;
    try {
      const snapshot = await this.readState();
      if (this.isCurrentToken(token) && revision === this.stateRevision) {
        this.emitSnapshot(snapshot, false);
      }
    } catch (error) {
      if (
        this.isCurrentToken(token) &&
        revision === this.stateRevision &&
        this.activeHandlers !== null
      ) {
        const message =
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : 'Failed to poll daemon state.';
        this.activeHandlers.onError?.(message);
      }
    } finally {
      if (
        this.activeHandlers !== null &&
        this.isConnected() &&
        !this.isDocumentHidden()
      ) {
        if (!this.isCurrentToken(token)) {
          this.clearPollTimer();
          void this.runPoll(this.subscriptionToken);
        } else {
          this.scheduleNextPoll(token);
        }
      }
    }
  }

  private async callTool<T>(
    name: string,
    args: Record<string, unknown>,
    schema: SchemaParser<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (isSignalAborted(signal)) {
      throw createAbortError();
    }

    let result: ToolCallResultLike;
    try {
      const isCliTool =
        name === 'app_reply_session' || name === 'app_handoff_session';
      result = await this.app.callServerTool(
        { name, arguments: args },
        isCliTool
          ? { signal, timeout: CLI_TOOL_TIMEOUT_MS }
          : signal !== undefined
            ? { signal }
            : undefined,
      );
    } catch (error) {
      throw normalizeThrownError(error);
    }

    if (isSignalAborted(signal)) {
      throw createAbortError();
    }

    if (result.isError === true) {
      throw mapToolErrorResult(result);
    }

    let payload: unknown = result.structuredContent;
    if (payload === undefined) {
      const text = extractTextFromContent(result.content);
      if (text === undefined || text.trim().length === 0) {
        throw new DaemonApiError(`Empty MCP tool response from ${name}.`, 500);
      }
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        throw new DaemonApiError(
          `Invalid JSON response from MCP tool ${name}.`,
          500,
        );
      }
    }

    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new DaemonApiError(
        `Invalid MCP tool response schema (${name}): ${parsed.error.message}`,
        502,
        'INVALID_RESPONSE',
      );
    }
    if (name !== 'app_get_state' && name !== 'app_get_session_diff') {
      this.invalidatePoll();
      this.inputHint = undefined;
      this.pendingResultTarget = undefined;
      if (name !== 'app_launch_session' || this.pendingLaunchId !== undefined) {
        this.bootstrapSuperseded = true;
      }
    }
    return parsed.data;
  }
}

/** Factory helper creating a {@link McpAppTransport} instance. */
export function createMcpAppTransport(
  options: McpAppTransportOptions = {},
): McpAppTransport {
  return new McpAppTransport(options);
}
