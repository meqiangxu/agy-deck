import {
  AGY_DECK_SESSION_ID_ENV,
  type ApprovalWaitRequest,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  normalizeSessionId,
} from '@agy-deck/shared';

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

function pickFirstNonEmptyString(value: unknown): string | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  for (const item of value) {
    if (typeof item === 'string' && item.trim().length > 0) {
      return item.trim();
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

function pickPositiveInt(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
      return value;
    }
  }
  return undefined;
}

function normalizeToolInput(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) {
    return {};
  }
  if (isRecord(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return {};
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        return parsed;
      }
    } catch {
      // Fall through to raw string wrapper when input is not a JSON object.
    }
    return { raw: value };
  }
  return { value };
}

/**
 * Parses raw `PreToolUse` stdin JSON into a daemon {@link ApprovalWaitRequest},
 * returning `null` if the input is empty, malformed, or lacks required fields.
 */
export function parseApprovalInput(
  rawInput: string,
  fallbackCwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = {},
): ApprovalWaitRequest | null {
  return parseApprovalPayload(rawInput, fallbackCwd, env)?.request ?? null;
}

/** Keep the tool identity even when daemon correlation is unavailable. */
export function parseApprovalPayload(
  rawInput: string,
  fallbackCwd: string,
  env: NodeJS.ProcessEnv,
): { toolName: string; request: ApprovalWaitRequest | null } | null {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!isRecord(parsed)) {
    return null;
  }

  const workspace = isRecord(parsed.workspace) ? parsed.workspace : undefined;
  const tool = isRecord(parsed.tool) ? parsed.tool : undefined;
  const toolCall = isRecord(parsed.toolCall) ? parsed.toolCall : undefined;

  const sessionId = pickValidSessionId(
    env[AGY_DECK_SESSION_ID_ENV],
    parsed.sessionId,
    parsed.session_id,
    parsed.conversationId,
    parsed.conversation_id,
  );
  const toolName = pickNonEmptyString(
    parsed.toolName,
    parsed.tool_name,
    tool?.name,
    toolCall?.name,
  );
  if (!toolName) {
    return null;
  }
  if (!sessionId) {
    return { toolName, request: null };
  }

  const cwd =
    pickNonEmptyString(
      parsed.cwd,
      workspace?.current_dir,
      workspace?.project_dir,
      pickFirstNonEmptyString(parsed.workspacePaths),
      fallbackCwd,
    ) ?? process.cwd();

  const rawToolInput =
    parsed.toolInput ??
    parsed.tool_input ??
    tool?.input ??
    parsed.input ??
    parsed.arguments ??
    parsed.args ??
    toolCall?.args;
  const toolInput = normalizeToolInput(rawToolInput);

  const rawTimeoutMs = pickPositiveInt(parsed.timeoutMs, parsed.timeout_ms);
  const timeoutMs =
    rawTimeoutMs !== undefined
      ? Math.min(rawTimeoutMs, DEFAULT_APPROVAL_TIMEOUT_MS)
      : undefined;

  const request = {
    sessionId,
    cwd,
    toolName,
    toolInput,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
  return { toolName, request };
}
