import { type WsEvent, wsEventSchema } from '@agy-deck/shared';
import { resolveWsUrl } from '../config/endpoints.js';
import { type ConnectionStatus } from '../store/dashboard-store.js';

const DEFAULT_INITIAL_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_BACKOFF_FACTOR = 2;
const DEFAULT_JITTER_RATIO = 0.2;

/** Minimal WebSocket-compatible interface for browser and test doubles. */
export interface WebSocketLike {
  readonly readyState?: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

/** Options for computing exponential backoff reconnect delays. */
export interface ReconnectDelayOptions {
  initialDelayMs?: number;
  maxDelayMs?: number;
  backoffFactor?: number;
  jitterRatio?: number;
  random?: () => number;
}

/** Configuration options for {@link DaemonWsClient}. */
export interface DaemonWsClientOptions extends ReconnectDelayOptions {
  url?: string;
  onEvent: (event: WsEvent) => void;
  onStatusChange: (status: ConnectionStatus) => void;
  onError?: (message: string) => void;
  createWebSocket?: (url: string) => WebSocketLike;
}

/**
 * Computes the exponential backoff delay in milliseconds for a given attempt,
 * capped at `maxDelayMs` with optional symmetric jitter.
 */
export function computeReconnectDelayMs(
  attempt: number,
  options: ReconnectDelayOptions = {},
): number {
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const backoffFactor = options.backoffFactor ?? DEFAULT_BACKOFF_FACTOR;
  const jitterRatio = options.jitterRatio ?? DEFAULT_JITTER_RATIO;
  const random = options.random ?? Math.random;

  const safeAttempt = Math.max(0, attempt);
  const exponential = initialDelayMs * Math.pow(backoffFactor, safeAttempt);
  const capped = Math.min(maxDelayMs, exponential);

  if (jitterRatio <= 0) {
    return Math.round(capped);
  }

  const jitterOffset = (random() * 2 - 1) * jitterRatio;
  const jittered = capped * (1 + jitterOffset);
  return Math.max(0, Math.min(maxDelayMs, Math.round(jittered)));
}

function defaultCreateWebSocket(url: string): WebSocketLike {
  const ws = new WebSocket(url);
  const adapter: WebSocketLike = {
    get readyState() {
      return ws.readyState;
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    close(code?: number, reason?: string) {
      ws.close(code, reason);
    },
  };
  ws.onopen = (event) => {
    adapter.onopen?.(event);
  };
  ws.onmessage = (event) => {
    adapter.onmessage?.(event);
  };
  ws.onerror = (event) => {
    adapter.onerror?.(event);
  };
  ws.onclose = (event) => {
    adapter.onclose?.(event);
  };
  return adapter;
}

/**
 * Auto-reconnecting WebSocket client that parses `@agy-deck/shared` WS events
 * and reports connection lifecycle transitions.
 */
export class DaemonWsClient {
  private readonly url: string;
  private readonly onEvent: (event: WsEvent) => void;
  private readonly onStatusChange: (status: ConnectionStatus) => void;
  private readonly onError: ((message: string) => void) | undefined;
  private readonly createWebSocket: (url: string) => WebSocketLike;
  private readonly delayOptions: ReconnectDelayOptions;

  private activeSocket: WebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private started = false;

  constructor(options: DaemonWsClientOptions) {
    this.url = resolveWsUrl(options.url);
    this.onEvent = options.onEvent;
    this.onStatusChange = options.onStatusChange;
    this.onError = options.onError;
    this.createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.delayOptions = {
      initialDelayMs: options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS,
      maxDelayMs: options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
      backoffFactor: options.backoffFactor ?? DEFAULT_BACKOFF_FACTOR,
      jitterRatio: options.jitterRatio ?? DEFAULT_JITTER_RATIO,
      random: options.random ?? Math.random,
    };
  }

  /** Starts the WebSocket connection loop (idempotent). */
  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.connect();
  }

  /** Stops the client, cancels pending reconnects, and closes the socket. */
  stop(): void {
    this.started = false;
    this.clearReconnectTimer();

    if (this.activeSocket !== null) {
      const socket = this.activeSocket;
      this.activeSocket = null;
      this.detachHandlers(socket);
      try {
        socket.close(1000, 'Client stopped');
      } catch {
        // Ignore close errors during teardown.
      }
    }

    this.onStatusChange('disconnected');
  }

  /** Returns the current zero-based reconnect attempt counter. */
  getReconnectAttempt(): number {
    return this.reconnectAttempt;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private detachHandlers(socket: WebSocketLike): void {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
  }

  private connect(): void {
    if (!this.started) {
      return;
    }

    this.clearReconnectTimer();
    this.onStatusChange('connecting');

    let socket: WebSocketLike;
    try {
      socket = this.createWebSocket(this.url);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to create WebSocket';
      this.onError?.(message);
      this.onStatusChange('disconnected');
      this.scheduleReconnect();
      return;
    }

    this.activeSocket = socket;

    socket.onopen = () => {
      if (!this.started || socket !== this.activeSocket) {
        return;
      }
      this.reconnectAttempt = 0;
      this.onStatusChange('connected');
    };

    socket.onmessage = (event) => {
      if (!this.started || socket !== this.activeSocket) {
        return;
      }
      this.handleMessage(event.data);
    };

    socket.onerror = () => {
      if (!this.started || socket !== this.activeSocket) {
        return;
      }
      this.onError?.('WebSocket connection error');
    };

    socket.onclose = () => {
      if (socket !== this.activeSocket) {
        return;
      }
      this.detachHandlers(socket);
      this.activeSocket = null;
      this.onStatusChange('disconnected');
      if (this.started) {
        this.scheduleReconnect();
      }
    };
  }

  private handleMessage(rawData: unknown): void {
    if (typeof rawData !== 'string') {
      this.onError?.('Received non-text WebSocket frame');
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawData) as unknown;
    } catch {
      this.onError?.('Received malformed JSON WebSocket frame');
      return;
    }

    const result = wsEventSchema.safeParse(parsedJson);
    if (!result.success) {
      this.onError?.(`Invalid WebSocket event: ${result.error.message}`);
      return;
    }

    try {
      this.onEvent(result.data);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Error handling WS event';
      this.onError?.(message);
    }
  }

  private scheduleReconnect(): void {
    if (!this.started || this.reconnectTimer !== null) {
      return;
    }

    const delayMs = computeReconnectDelayMs(
      this.reconnectAttempt,
      this.delayOptions,
    );
    this.reconnectAttempt += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }
}
