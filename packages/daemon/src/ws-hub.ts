import { type Server as HttpServer, type IncomingMessage } from 'node:http';
import { type Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { type InitStatePayload, type WsEvent } from '@agy-deck/shared';
import { isLoopbackOrigin } from './config.js';

/** Default maximum WebSocket message payload size (64 KiB). */
export const DEFAULT_WS_MAX_PAYLOAD_BYTES = 64 * 1024;

/** Configuration options for {@link WsHub}. */
export interface WsHubOptions {
  maxPayload?: number;
}

/**
 * Manages WebSocket dashboard connections on a dedicated upgrade path and
 * broadcasts daemon state events to all connected clients.
 */
export class WsHub {
  private readonly wss: WebSocketServer;
  private attachedServer: HttpServer | undefined;
  private upgradeHandler:
    ((req: IncomingMessage, socket: Duplex, head: Buffer) => void) | undefined;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(options: WsHubOptions = {}) {
    const maxPayload = options.maxPayload ?? DEFAULT_WS_MAX_PAYLOAD_BYTES;
    if (!Number.isInteger(maxPayload) || maxPayload <= 0) {
      throw new RangeError(
        `Invalid WebSocket maxPayload: ${String(maxPayload)}`,
      );
    }
    this.wss = new WebSocketServer({ noServer: true, maxPayload });
  }

  private detach(): void {
    if (this.attachedServer && this.upgradeHandler) {
      this.attachedServer.off('upgrade', this.upgradeHandler);
      this.upgradeHandler = undefined;
      this.attachedServer = undefined;
    }
  }

  /**
   * Attaches WebSocket upgrade handling to an HTTP server on the given path,
   * sending INIT_STATE immediately when a client connects.
   */
  attach(
    server: HttpServer,
    wsPath: string,
    getInitState: () => InitStatePayload,
  ): void {
    if (this.closed) {
      throw new Error('Cannot attach a closed WsHub');
    }
    this.detach();
    this.attachedServer = server;

    this.upgradeHandler = (req, socket, head) => {
      let pathname = '/';
      try {
        pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      } catch {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }

      if (pathname !== wsPath) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }

      const originHeader = req.headers.origin;
      if (originHeader !== undefined && !isLoopbackOrigin(originHeader)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      this.wss.handleUpgrade(req, socket, head, (client) => {
        client.on('error', (error) => {
          console.warn('[daemon] WebSocket client error:', error.message);
        });

        const initEvent: WsEvent = {
          type: 'INIT_STATE',
          payload: getInitState(),
        };

        if (client.readyState === WebSocket.OPEN) {
          try {
            client.send(JSON.stringify(initEvent));
          } catch (error) {
            console.warn('[daemon] Failed to send INIT_STATE:', error);
          }
        }
      });
    };

    server.on('upgrade', this.upgradeHandler);
  }

  /** Broadcasts a typed event to all currently open WebSocket clients. */
  broadcast(event: WsEvent): void {
    if (this.wss.clients.size === 0) {
      return;
    }
    const serialized = JSON.stringify(event);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(serialized);
        } catch (error) {
          console.warn('[daemon] WebSocket broadcast send error:', error);
        }
      }
    }
  }

  /** Returns the number of connected WebSocket clients. */
  getClientCount(): number {
    return this.wss.clients.size;
  }

  /** Closes all active WebSocket clients and shuts down the WebSocketServer. */
  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closed = true;
    this.detach();

    for (const client of this.wss.clients) {
      try {
        client.terminate();
      } catch {
        // Ignore errors while terminating clients during shutdown.
      }
    }

    this.closePromise = new Promise<void>((resolve) => {
      this.wss.close(() => {
        resolve();
      });
    });

    return this.closePromise;
  }
}
