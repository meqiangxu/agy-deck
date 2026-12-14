import http from 'node:http';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  API_ROUTES,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_STATUS_REPORT_TIMEOUT_MS,
  getDaemonBaseUrl,
  type IngestStatusRequest,
  type SessionStatus,
  normalizeTimestampMs,
} from '@agy-deck/shared';
import { resolveDaemonEndpoint } from './index.js';

export const DEFAULT_MAX_STDIN_BYTES = 1024 * 1024;
const MAX_PROJECT_LENGTH = 32;
const MAX_BRANCH_LENGTH = 32;
const MAX_ACTION_LENGTH = 48;

const VALID_SESSION_STATUSES: Record<SessionStatus, true> = {
  running: true,
  blocked: true,
  idle: true,
  done: true,
  error: true,
  archived: true,
};

/** Display fields extracted from stdin for terminal statusLine output. */
export interface StatusDisplayInfo {
  projectName: string;
  branch?: string;
  status?: SessionStatus;
  contextUsagePct?: number;
  currentAction?: string;
}

/** Normalized statusLine parse result for terminal output and daemon ingest. */
export interface ParsedStatusInput {
  display: StatusDisplayInfo;
  ingestPayload: IngestStatusRequest | null;
}

/** Transport callback used to deliver status payloads to the daemon. */
export type StatusTransport = (
  payload: IngestStatusRequest,
  options: { endpoint: string; timeoutMs: number },
) => Promise<boolean>;

/** Injectable options for running the status-reporter pipeline. */
export interface StatusReporterOptions {
  stdin?: Readable;
  stdout?: Writable;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxStdinBytes?: number;
  transport?: StatusTransport;
}

/** Outcome returned by {@link runStatusReporter}. */
export interface StatusReporterResult {
  statusLine: string;
  posted: boolean;
  parsed: ParsedStatusInput;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function pickString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string') {
      return value;
    }
  }
  return undefined;
}

function pickBoolean(...values: unknown[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === 'boolean') {
      return value;
    }
  }
  return undefined;
}

function pickFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function pickNonNegativeInt(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
      return value;
    }
  }
  return undefined;
}

function clampPct(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function normalizeContextPct(
  rawPct: number | undefined,
  usedTokens: number | undefined,
  windowSize: number | undefined,
): number | undefined {
  if (rawPct !== undefined) {
    return clampPct(rawPct);
  }
  if (
    usedTokens !== undefined &&
    usedTokens >= 0 &&
    windowSize !== undefined &&
    windowSize > 0
  ) {
    return clampPct((usedTokens / windowSize) * 100);
  }
  return undefined;
}

function normalizeStatus(value: unknown): SessionStatus | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (Object.hasOwn(VALID_SESSION_STATUSES, trimmed)) {
    return trimmed as SessionStatus;
  }
  return undefined;
}

function normalizeDirtyFiles(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const files: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim().length > 0) {
      files.push(item.trim());
    }
  }
  return files;
}

function deriveProjectName(targetPath: string): string {
  const base = path.basename(targetPath.trim());
  return base.length > 0 ? base : 'agy-deck';
}

function sanitizeSingleLine(value: string): string {
  // Strip ANSI CSI/OSC sequences and ASCII control characters.
  const withoutAnsi = value
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');
  // eslint-disable-next-line no-control-regex
  const withoutControls = withoutAnsi.replace(/[\u0000-\u001f\u007f]/g, ' ');
  return withoutControls.replace(/\s+/g, ' ').trim();
}

function truncateField(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength <= 3) {
    return value.slice(0, maxLength);
  }
  return `${value.slice(0, maxLength - 3)}...`;
}

/**
 * Resolves the daemon status ingest endpoint from options or environment
 * variables, falling back silently to the default endpoint if malformed.
 */
export function resolveStatusEndpoint(options?: {
  baseUrl?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = options?.env ?? process.env;
  const defaultEndpoint = resolveDaemonEndpoint(API_ROUTES.ingestStatus);

  try {
    const explicitUrl = options?.baseUrl?.trim();
    if (explicitUrl) {
      return resolveDaemonEndpoint(API_ROUTES.ingestStatus, explicitUrl);
    }

    const envUrl = env.AGY_DECK_DAEMON_URL?.trim();
    if (envUrl) {
      return resolveDaemonEndpoint(API_ROUTES.ingestStatus, envUrl);
    }

    const rawHost = env.AGY_DECK_HOST?.trim();
    const rawPort = env.AGY_DECK_PORT?.trim();
    if (rawHost || rawPort) {
      const host =
        rawHost && rawHost.length > 0 ? rawHost : DEFAULT_DAEMON_HOST;
      const port = rawPort ? Number(rawPort) : DEFAULT_DAEMON_PORT;
      const baseUrl = getDaemonBaseUrl(host, port);
      return resolveDaemonEndpoint(API_ROUTES.ingestStatus, baseUrl);
    }
  } catch {
    return defaultEndpoint;
  }

  return defaultEndpoint;
}

/**
 * Resolves the status-reporter HTTP timeout in milliseconds, falling back to
 * {@link DEFAULT_STATUS_REPORT_TIMEOUT_MS} when unset or invalid.
 */
export function resolveStatusTimeoutMs(options?: {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}): number {
  if (
    options?.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
  ) {
    return Math.max(1, Math.floor(options.timeoutMs));
  }

  const rawEnv = (options?.env ?? process.env).AGY_DECK_STATUS_TIMEOUT_MS;
  if (rawEnv !== undefined) {
    const parsed = Number(rawEnv.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(1, Math.floor(parsed));
    }
  }

  return DEFAULT_STATUS_REPORT_TIMEOUT_MS;
}

/**
 * Parses Antigravity CLI statusLine JSON from stdin into display metadata and
 * an optional normalized {@link IngestStatusRequest} payload.
 */
export function parseStatusInput(
  rawInput: string,
  fallbackCwd: string = process.cwd(),
): ParsedStatusInput {
  const safeFallbackCwd =
    fallbackCwd.trim().length > 0 ? fallbackCwd.trim() : process.cwd();
  const fallbackDisplay: StatusDisplayInfo = {
    projectName: deriveProjectName(safeFallbackCwd),
  };

  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return { display: fallbackDisplay, ingestPayload: null };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch {
    return { display: fallbackDisplay, ingestPayload: null };
  }

  if (!isRecord(parsedJson)) {
    return { display: fallbackDisplay, ingestPayload: null };
  }

  const workspace = isRecord(parsedJson.workspace)
    ? parsedJson.workspace
    : undefined;
  const git = isRecord(parsedJson.git) ? parsedJson.git : undefined;
  const contextWindow = isRecord(parsedJson.context_window)
    ? parsedJson.context_window
    : undefined;
  const usage = isRecord(parsedJson.usage) ? parsedJson.usage : undefined;
  const model = isRecord(parsedJson.model) ? parsedJson.model : undefined;

  const id = pickNonEmptyString(
    parsedJson.id,
    parsedJson.session_id,
    parsedJson.conversation_id,
  );
  const cwd =
    pickNonEmptyString(
      parsedJson.cwd,
      workspace?.current_dir,
      workspace?.project_dir,
    ) ?? safeFallbackCwd;
  const repoRoot = pickNonEmptyString(
    parsedJson.repoRoot,
    parsedJson.repo_root,
    workspace?.project_dir,
    git?.root,
  );
  const branch = pickNonEmptyString(parsedJson.branch, git?.branch);
  const isWorktree = pickBoolean(
    parsedJson.isWorktree,
    parsedJson.is_worktree,
    git?.is_worktree,
  );
  const status = normalizeStatus(parsedJson.status);
  const currentAction = pickString(
    parsedJson.currentAction,
    parsedJson.current_action,
    parsedJson.action,
  );
  const title = pickString(parsedJson.title, model?.display_name);
  const contextUsagePct = normalizeContextPct(
    pickFiniteNumber(
      parsedJson.contextUsagePct,
      parsedJson.context_usage_pct,
      contextWindow?.used_percentage,
    ),
    pickFiniteNumber(contextWindow?.total_input_tokens),
    pickFiniteNumber(contextWindow?.context_window_size),
  );
  const tokenCount = pickNonNegativeInt(
    parsedJson.tokenCount,
    parsedJson.token_count,
    usage?.total_tokens,
  );
  const dirtyFiles = normalizeDirtyFiles(
    parsedJson.dirtyFiles ?? parsedJson.dirty_files ?? git?.dirty_files,
  );
  const parentSessionId = pickNonEmptyString(
    parsedJson.parentSessionId,
    parsedJson.parent_session_id,
  );
  const rawUpdatedAt = pickNonNegativeInt(
    parsedJson.updatedAt,
    parsedJson.updated_at,
  );
  const updatedAt =
    rawUpdatedAt !== undefined ? normalizeTimestampMs(rawUpdatedAt) : undefined;

  const display: StatusDisplayInfo = {
    projectName: deriveProjectName(repoRoot ?? cwd),
    ...(branch !== undefined ? { branch } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(contextUsagePct !== undefined ? { contextUsagePct } : {}),
    ...(currentAction !== undefined && currentAction.trim().length > 0
      ? { currentAction }
      : {}),
  };

  if (id === undefined) {
    return { display, ingestPayload: null };
  }

  const ingestPayload: IngestStatusRequest = {
    id,
    cwd,
    ...(title !== undefined ? { title } : {}),
    ...(repoRoot !== undefined ? { repoRoot } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(isWorktree !== undefined ? { isWorktree } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(currentAction !== undefined ? { currentAction } : {}),
    ...(contextUsagePct !== undefined ? { contextUsagePct } : {}),
    ...(tokenCount !== undefined ? { tokenCount } : {}),
    ...(dirtyFiles !== undefined ? { dirtyFiles } : {}),
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };

  return { display, ingestPayload };
}

/**
 * Formats a sanitized single-line status summary for terminal statusLine
 * output.
 */
export function formatStatusLine(display: StatusDisplayInfo): string {
  const project = truncateField(
    sanitizeSingleLine(display.projectName) || 'agy-deck',
    MAX_PROJECT_LENGTH,
  );
  const cleanBranch = display.branch
    ? truncateField(sanitizeSingleLine(display.branch), MAX_BRANCH_LENGTH)
    : '';
  const header =
    cleanBranch.length > 0 ? `${project} (${cleanBranch})` : project;

  const parts: string[] = [header];
  if (display.status !== undefined) {
    parts.push(display.status);
  }
  if (
    display.contextUsagePct !== undefined &&
    Number.isFinite(display.contextUsagePct)
  ) {
    const pct = Math.round(clampPct(display.contextUsagePct));
    parts.push(`ctx ${String(pct)}%`);
  }
  if (display.currentAction !== undefined) {
    const cleanAction = truncateField(
      sanitizeSingleLine(display.currentAction),
      MAX_ACTION_LENGTH,
    );
    if (cleanAction.length > 0) {
      parts.push(cleanAction);
    }
  }

  return parts.join(' | ');
}

/**
 * Sends a status payload to the local daemon using `node:http` (or lazy
 * `node:https`) with a strict wall-clock timeout. Never rejects or logs.
 */
export async function postStatusToDaemon(
  payload: IngestStatusRequest,
  options?: { endpoint?: string; timeoutMs?: number },
): Promise<boolean> {
  let targetUrl: URL;
  try {
    targetUrl = new URL(options?.endpoint ?? resolveStatusEndpoint());
  } catch {
    return false;
  }

  const timeoutMs = resolveStatusTimeoutMs({ timeoutMs: options?.timeoutMs });
  const body = JSON.stringify(payload);

  let requester: typeof http.request;
  if (targetUrl.protocol === 'https:') {
    const httpsModule = await import('node:https');
    requester = httpsModule.default.request;
  } else if (targetUrl.protocol === 'http:') {
    requester = http.request;
  } else {
    return false;
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let req: http.ClientRequest | undefined;

    const finish = (ok: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };

    const timer = setTimeout(() => {
      req?.destroy();
      finish(false);
    }, timeoutMs);

    try {
      req = requester(
        targetUrl,
        {
          method: 'POST',
          agent: false,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(body)),
            Connection: 'close',
          },
        },
        (res) => {
          res.resume();
          const status = res.statusCode ?? 0;
          finish(status >= 200 && status < 300);
        },
      );

      req.on('error', () => {
        finish(false);
      });

      req.end(body);
    } catch {
      finish(false);
    }
  });
}

/**
 * Reads stdin up to {@link maxBytes}, returning `''` immediately for TTYs,
 * oversized inputs, or stream errors.
 */
export async function readStdin(
  stdin: Readable,
  maxBytes: number = DEFAULT_MAX_STDIN_BYTES,
): Promise<string> {
  if ((stdin as { isTTY?: boolean }).isTTY === true || maxBytes <= 0) {
    return '';
  }

  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let done = false;

    const cleanup = (): void => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onError);
    };

    const finish = (value: string): void => {
      if (done) {
        return;
      }
      done = true;
      cleanup();
      resolve(value);
    };

    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        stdin.pause();
        finish('');
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      finish(Buffer.concat(chunks).toString('utf8'));
    };

    const onError = (): void => {
      finish('');
    };

    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
  });
}

/**
 * Runs the status-reporter pipeline: reads stdin, prints a sanitized terminal
 * statusLine to stdout, and posts valid payloads to the daemon.
 */
export async function runStatusReporter(
  options?: StatusReporterOptions,
): Promise<StatusReporterResult> {
  const stdin = options?.stdin ?? process.stdin;
  const stdout = options?.stdout ?? process.stdout;
  const env = options?.env ?? process.env;
  const cwd = options?.cwd ?? process.cwd();
  const maxStdinBytes = options?.maxStdinBytes ?? DEFAULT_MAX_STDIN_BYTES;
  const transport = options?.transport ?? postStatusToDaemon;

  const rawInput = await readStdin(stdin, maxStdinBytes);
  const parsed = parseStatusInput(rawInput, cwd);
  const statusLine = formatStatusLine(parsed.display);

  try {
    stdout.write(`${statusLine}\n`);
  } catch {
    // Ignore stdout write errors to keep hook execution non-blocking.
  }

  let posted = false;
  if (parsed.ingestPayload !== null) {
    const endpoint = resolveStatusEndpoint({
      ...(options?.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      env,
    });
    const timeoutMs = resolveStatusTimeoutMs({
      ...(options?.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
      env,
    });
    posted = await transport(parsed.ingestPayload, { endpoint, timeoutMs });
  }

  return { statusLine, posted, parsed };
}
