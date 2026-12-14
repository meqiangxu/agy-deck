import path from 'node:path';
import { type SessionState } from '@agy-deck/shared';
import {
  type GitProbeResult,
  type GitWorktreeInfo,
  probeGitDirectory,
} from './git-prober.js';
import { type DaemonStore } from './store.js';

/** Options for configuring the GitProbeScheduler. */
export interface GitProbeSchedulerOptions {
  store: DaemonStore;
  intervalMs: number;
  timeoutMs: number;
  debounceMs: number;
  concurrency: number;
  probeFn?: typeof probeGitDirectory;
}

/**
 * Periodically and on-demand probes active session directories with Git,
 * deduplicating concurrent probes per cwd and capping concurrency.
 */
export class GitProbeScheduler {
  private readonly store: DaemonStore;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly debounceMs: number;
  private readonly concurrency: number;
  private readonly probeFn: typeof probeGitDirectory;

  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly debounceTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly inFlightCwds = new Set<string>();
  private readonly pendingCwds = new Set<string>();
  private readonly inFlightPromises = new Set<Promise<void>>();
  private readonly worktreesByRepoRoot = new Map<string, GitWorktreeInfo[]>();
  private readonly abortController = new AbortController();
  private activeProbes = 0;
  private readonly slotWaiters: Array<(acquired: boolean) => void> = [];
  private sweepInFlight = false;
  private stopped = false;

  constructor(options: GitProbeSchedulerOptions) {
    this.store = options.store;
    this.intervalMs = options.intervalMs;
    this.timeoutMs = options.timeoutMs;
    this.debounceMs = options.debounceMs;
    this.concurrency = Math.max(1, options.concurrency);
    this.probeFn = options.probeFn ?? probeGitDirectory;
  }

  private isStopped(): boolean {
    return this.stopped;
  }

  private acquireSlot(): Promise<boolean> {
    if (this.isStopped()) {
      return Promise.resolve(false);
    }
    if (this.activeProbes < this.concurrency) {
      this.activeProbes += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      this.slotWaiters.push(resolve);
    });
  }

  private releaseSlot(): void {
    while (this.slotWaiters.length > 0) {
      const next = this.slotWaiters.shift();
      if (next === undefined) {
        continue;
      }
      if (this.isStopped()) {
        next(false);
        continue;
      }
      next(true);
      return;
    }
    this.activeProbes = Math.max(0, this.activeProbes - 1);
  }

  private async runProbeSafe(cwdKey: string): Promise<GitProbeResult> {
    try {
      return await this.probeFn(cwdKey, {
        timeoutMs: this.timeoutMs,
        signal: this.abortController.signal,
      });
    } catch (error: unknown) {
      return {
        kind: 'error',
        cwd: cwdKey,
        isGitRepo: false,
        isWorktree: false,
        dirtyFiles: [],
        worktrees: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Starts the periodic Git probe timer if not already running or stopped. */
  start(): void {
    if (this.stopped || this.timer !== undefined) {
      return;
    }

    this.timer = setInterval(() => {
      void this.probeAll().catch((error: unknown) => {
        console.error('[daemon] Git probe sweep failed:', error);
      });
    }, this.intervalMs);

    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }

    void this.probeAll().catch((error: unknown) => {
      console.error('[daemon] Initial git probe sweep failed:', error);
    });
  }

  /**
   * Stops periodic and debounced probing, aborts active Git subprocesses,
   * and waits for all in-flight probe tasks to settle.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }

    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.pendingCwds.clear();
    for (const wake of this.slotWaiters.splice(0)) {
      wake(false);
    }
    this.abortController.abort();

    while (this.inFlightPromises.size > 0) {
      await Promise.allSettled([...this.inFlightPromises]);
    }
  }

  /**
   * Schedules a debounced probe for a session working directory.
   */
  scheduleCwd(cwd: string): void {
    if (this.stopped) {
      return;
    }

    const cwdKey = path.resolve(cwd);
    const existingTimer = this.debounceTimers.get(cwdKey);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      this.debounceTimers.delete(cwdKey);
    }

    if (this.debounceMs === 0) {
      void this.probeCwd(cwdKey).catch((error: unknown) => {
        console.error('[daemon] Debounced git probe failed:', error);
      });
      return;
    }

    const timeout = setTimeout(() => {
      this.debounceTimers.delete(cwdKey);
      if (this.stopped) {
        return;
      }
      void this.probeCwd(cwdKey).catch((error: unknown) => {
        console.error('[daemon] Debounced git probe failed:', error);
      });
    }, this.debounceMs);

    if (typeof timeout.unref === 'function') {
      timeout.unref();
    }
    this.debounceTimers.set(cwdKey, timeout);
  }

  /**
   * Probes all unique active (non-archived) session working directories.
   */
  async probeAll(): Promise<SessionState[]> {
    if (this.stopped || this.sweepInFlight) {
      return [];
    }

    this.sweepInFlight = true;
    try {
      const uniqueCwds = new Set<string>();
      for (const session of this.store.getSnapshot().sessions) {
        if (session.status !== 'archived') {
          uniqueCwds.add(path.resolve(session.cwd));
        }
      }
      if (uniqueCwds.size === 0) {
        this.pruneWorktrees();
        return [];
      }
      return await this.probeCwds([...uniqueCwds]);
    } finally {
      this.sweepInFlight = false;
    }
  }

  /** Probes a single working directory with deduplication. */
  async probeCwd(cwd: string): Promise<SessionState[]> {
    if (this.stopped) {
      return [];
    }
    return await this.probeCwds([path.resolve(cwd)]);
  }

  /**
   * Prunes cached worktrees whose repository no longer has any active session.
   */
  pruneWorktrees(): void {
    if (this.worktreesByRepoRoot.size === 0) {
      return;
    }
    const activeRepoRoots = new Set<string>();
    for (const session of this.store.getSnapshot().sessions) {
      if (session.status !== 'archived' && session.repoRoot !== undefined) {
        activeRepoRoots.add(path.resolve(session.repoRoot));
      }
    }
    for (const repoRoot of this.worktreesByRepoRoot.keys()) {
      if (!activeRepoRoots.has(repoRoot)) {
        this.worktreesByRepoRoot.delete(repoRoot);
      }
    }
  }

  /** Returns cached worktree metadata for a canonical repoRoot. */
  getWorktrees(repoRoot: string): GitWorktreeInfo[] {
    const cached = this.worktreesByRepoRoot.get(path.resolve(repoRoot));
    return cached ? cached.map((entry) => ({ ...entry })) : [];
  }

  /** Returns a snapshot map of all cached repoRoot -> worktrees entries. */
  getAllWorktrees(): Map<string, GitWorktreeInfo[]> {
    const copy = new Map<string, GitWorktreeInfo[]>();
    for (const [repoRoot, entries] of this.worktreesByRepoRoot.entries()) {
      copy.set(
        repoRoot,
        entries.map((entry) => ({ ...entry })),
      );
    }
    return copy;
  }

  private async probeCwds(cwdKeys: readonly string[]): Promise<SessionState[]> {
    if (this.stopped) {
      return [];
    }

    const toRun: string[] = [];
    for (const cwdKey of new Set(cwdKeys)) {
      if (this.inFlightCwds.has(cwdKey)) {
        this.pendingCwds.add(cwdKey);
      } else {
        this.inFlightCwds.add(cwdKey);
        toRun.push(cwdKey);
      }
    }

    if (toRun.length === 0) {
      return [];
    }

    const resultsByCwd = new Map<string, GitProbeResult>();
    const runPromise = (async (): Promise<void> => {
      let nextIndex = 0;
      const workerCount = Math.min(this.concurrency, toRun.length);
      const workers: Array<Promise<void>> = [];

      for (let worker = 0; worker < workerCount; worker += 1) {
        workers.push(
          (async () => {
            while (!this.isStopped()) {
              const currentIndex = nextIndex;
              nextIndex += 1;
              if (currentIndex >= toRun.length) {
                return;
              }
              const cwdKey = toRun[currentIndex];
              if (cwdKey === undefined) {
                return;
              }

              const acquired = await this.acquireSlot();
              if (!acquired) {
                return;
              }

              try {
                if (this.isStopped()) {
                  return;
                }
                const result = await this.runProbeSafe(cwdKey);
                if (this.isStopped()) {
                  return;
                }
                resultsByCwd.set(cwdKey, result);

                if (result.kind === 'error') {
                  console.warn(
                    `[daemon] Git probe failed for ${cwdKey}: ${
                      result.error ?? 'unknown error'
                    }`,
                  );
                }
              } finally {
                this.releaseSlot();
              }
            }
          })(),
        );
      }

      await Promise.all(workers);
    })();

    this.inFlightPromises.add(runPromise);
    try {
      await runPromise;
    } finally {
      this.inFlightPromises.delete(runPromise);
      for (const cwdKey of toRun) {
        this.inFlightCwds.delete(cwdKey);
      }
    }

    if (this.isStopped()) {
      return [];
    }

    const updatedSessions = new Map<string, SessionState>();
    for (const session of this.store.applyGitProbeResults(resultsByCwd)) {
      updatedSessions.set(session.id, session);
    }

    for (const result of resultsByCwd.values()) {
      if (result.kind === 'git' && result.repoRoot !== undefined) {
        this.worktreesByRepoRoot.set(
          path.resolve(result.repoRoot),
          result.worktrees.map((entry) => ({ ...entry })),
        );
      }
    }
    this.pruneWorktrees();

    const trailingCwds: string[] = [];
    for (const cwdKey of toRun) {
      if (this.pendingCwds.delete(cwdKey)) {
        trailingCwds.push(cwdKey);
      }
    }

    if (trailingCwds.length > 0 && !this.isStopped()) {
      for (const session of await this.probeCwds(trailingCwds)) {
        updatedSessions.set(session.id, session);
      }
    }

    return [...updatedSessions.values()];
  }
}
