import {
  AGY_DECK_SESSION_ID_ENV,
  type IngestStatusRequest,
  normalizeSessionId,
} from '@agy-deck/shared';
import { type ParsedLifecycleInput } from './types.js';

export const MAX_LIFECYCLE_TITLE_LENGTH = 120;

const PROTOJSON_EMPTY = '{}';
const PROTOJSON_STOP_ALLOW = '{"decision":"allow"}';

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

function stripControlChars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      out += ' ';
    } else {
      out += input[i] ?? '';
    }
  }
  return out;
}

/**
 * Sanitizes a user prompt or title string for dashboard display by stripping
 * ASCII control characters, collapsing whitespace, and safely truncating.
 */
export function sanitizeLifecycleTitle(
  value: unknown,
  maxLength: number = MAX_LIFECYCLE_TITLE_LENGTH,
): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = stripControlChars(value).replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) {
    return undefined;
  }
  if (maxLength <= 0 || normalized.length <= maxLength) {
    return normalized;
  }
  if (maxLength <= 3) {
    return normalized.slice(0, maxLength);
  }
  return `${normalized.slice(0, maxLength - 3).trimEnd()}...`;
}

function hasToolError(value: unknown): boolean {
  if (value === undefined || value === null || value === false) {
    return false;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  if (isRecord(value)) {
    return Object.keys(value).length > 0;
  }
  return true;
}

function buildEventPayload(
  eventName: string,
  parsed: Record<string, unknown>,
  base: { id: string; cwd: string },
): IngestStatusRequest | null {
  switch (eventName) {
    case 'SessionStart': {
      const title = sanitizeLifecycleTitle(parsed.lastUserInput);
      return {
        ...base,
        status: 'running',
        ...(title !== undefined ? { title } : {}),
        currentAction: 'Session started',
      };
    }
    case 'PreInvocation': {
      const invocationNum = parsed.invocationNum;
      const isTurnStart =
        invocationNum === undefined ||
        (typeof invocationNum === 'number' && invocationNum === 0);
      if (isTurnStart) {
        const title = sanitizeLifecycleTitle(parsed.lastUserInput);
        return {
          ...base,
          status: 'running',
          ...(title !== undefined ? { title } : {}),
          currentAction: 'Thinking...',
        };
      }
      return {
        ...base,
        status: 'running',
        currentAction: 'Processing tool results...',
      };
    }
    case 'PostInvocation': {
      const fullyIdle = parsed.fullyIdle === true;
      return {
        ...base,
        status: fullyIdle ? 'idle' : 'running',
        currentAction: fullyIdle ? 'Waiting for input' : 'Invocation completed',
      };
    }
    case 'PostToolUse': {
      const toolCall = isRecord(parsed.toolCall) ? parsed.toolCall : undefined;
      const tool = isRecord(parsed.tool) ? parsed.tool : undefined;
      const toolName = pickNonEmptyString(
        toolCall?.name,
        parsed.toolName,
        parsed.tool_name,
        tool?.name,
      );
      const isError = hasToolError(parsed.error);
      let currentAction: string;
      if (isError) {
        currentAction = toolName ? `Tool failed: ${toolName}` : 'Tool failed';
      } else {
        currentAction = toolName
          ? `Completed tool: ${toolName}`
          : 'Tool completed';
      }
      return {
        ...base,
        status: isError ? 'error' : 'running',
        currentAction,
      };
    }
    case 'Stop': {
      const rawReason =
        typeof parsed.terminationReason === 'string'
          ? parsed.terminationReason.trim().toUpperCase()
          : '';
      if (rawReason === 'ERROR') {
        return {
          ...base,
          status: 'error',
          currentAction: 'Session ended with error',
        };
      }
      if (rawReason === 'USER_CANCELED') {
        return {
          ...base,
          status: 'idle',
          currentAction: 'Canceled by user',
        };
      }
      return {
        ...base,
        status: 'done',
        currentAction: 'Turn completed',
      };
    }
    default:
      return null;
  }
}

/**
 * Parses an Antigravity lifecycle hook protojson stdin payload into the
 * strict protojson stdout response and optional daemon status ingest payload.
 */
export function parseLifecycleInput(
  rawInput: string,
  fallbackCwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = {},
): ParsedLifecycleInput {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return { protojsonOutput: PROTOJSON_EMPTY, ingestPayload: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { protojsonOutput: PROTOJSON_EMPTY, ingestPayload: null };
  }

  if (!isRecord(parsed)) {
    return { protojsonOutput: PROTOJSON_EMPTY, ingestPayload: null };
  }

  const eventName = pickNonEmptyString(
    parsed.hookEventName,
    parsed.hook_event_name,
  );
  const protojsonOutput =
    eventName === 'Stop' ? PROTOJSON_STOP_ALLOW : PROTOJSON_EMPTY;

  if (!eventName) {
    return { protojsonOutput, ingestPayload: null };
  }

  // Match approval-gate so mixed payloads update the same session and cwd.
  const id = pickValidSessionId(
    env[AGY_DECK_SESSION_ID_ENV],
    parsed.sessionId,
    parsed.session_id,
    parsed.conversationId,
    parsed.conversation_id,
  );
  if (!id) {
    return { eventName, protojsonOutput, ingestPayload: null };
  }

  const workspace = isRecord(parsed.workspace) ? parsed.workspace : undefined;
  const cwd =
    pickNonEmptyString(
      parsed.cwd,
      workspace?.current_dir,
      workspace?.project_dir,
      pickFirstNonEmptyString(parsed.workspacePaths),
      fallbackCwd,
    ) ?? process.cwd();

  const ingestPayload = buildEventPayload(eventName, parsed, { id, cwd });
  return { eventName, protojsonOutput, ingestPayload };
}
