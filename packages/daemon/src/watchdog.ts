import { type SessionState } from '@agy-deck/shared';
import { DEFAULT_LIFECYCLE_IDLE_TIMEOUT_MS } from './config.js';
import { type DaemonStore } from './store.js';

/** Options for configuring the heartbeat idle watchdog. */
export interface HeartbeatWatchdogOptions {
  store: DaemonStore;
  idleTimeoutMs: number;
  lifecycleIdleTimeoutMs?: number;
  intervalMs: number;
}

/**
 * Periodically checks for running sessions whose heartbeats have gone stale
 * and downgrades them to idle.
 */
export class HeartbeatWatchdog {
  private readonly store: DaemonStore;
  private readonly idleTimeoutMs: number;
  private readonly lifecycleIdleTimeoutMs: number;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: HeartbeatWatchdogOptions) {
    this.store = options.store;
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.lifecycleIdleTimeoutMs =
      options.lifecycleIdleTimeoutMs ?? DEFAULT_LIFECYCLE_IDLE_TIMEOUT_MS;
    this.intervalMs = options.intervalMs;
  }

  /** Starts the periodic idle-check timer if not already running. */
  start(): void {
    if (this.timer !== undefined) {
      return;
    }

    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        console.error('[daemon] Watchdog tick failed:', error);
      }
    }, this.intervalMs);

    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  /** Runs a single idle-check pass and returns any downgraded sessions. */
  tick(): SessionState[] {
    return this.store.downgradeStaleRunningSessions(
      this.idleTimeoutMs,
      this.lifecycleIdleTimeoutMs,
    );
  }

  /** Stops the periodic idle-check timer. */
  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
