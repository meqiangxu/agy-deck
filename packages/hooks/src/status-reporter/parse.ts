import path from 'node:path';
import {
  AGY_DECK_SESSION_ID_ENV,
  type IngestStatusRequest,
  type SessionStatus,
  normalizeSessionId,
  normalizeTimestampMs,
} from '@agy-deck/shared';
import { type ParsedStatusInput, type StatusDisplayInfo } from './types.js';

const VALID_SESSION_STATUSES: Record<SessionStatus, true> = {
  running: true,
  blocked: true,
  idle: true,
  done: true,
  error: true,
  archived: true,
};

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

function pickValidSessionId(...values: unknown[]): string | undefined {
  for (const value of values) {
    const normalized = normalizeSessionId(value);
    if (normalized !== null) {
      return normalized;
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

/** Clamps a percentage value into the inclusive `[0, 100]` range. */
export function clampPct(value: number): number {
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

/**
 * Parses Antigravity CLI statusLine JSON from stdin into display metadata and
 * an optional normalized {@link IngestStatusRequest} payload.
 */
export function parseStatusInput(
  rawInput: string,
  fallbackCwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = {},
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

  const id = pickValidSessionId(
    env[AGY_DECK_SESSION_ID_ENV],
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
    git?.root,
    workspace?.project_dir,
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
  const title = pickNonEmptyString(parsedJson.title);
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
