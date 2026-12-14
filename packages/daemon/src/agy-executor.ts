import crypto from 'node:crypto';
import { type SessionState, sessionIdSchema } from '@agy-deck/shared';
import {
  type CommandRunner,
  type RunCommandFailure,
  execFileCommandRunner,
} from './command-runner.js';
import {
  DEFAULT_AGY_COMMAND_TIMEOUT_MS,
  DEFAULT_AGY_MAX_BUFFER_BYTES,
  resolveAgyBin,
} from './config.js';
import { DirectoryValidationError, validateDirectory } from './directory.js';
import {
  SessionLaunchError,
  type SessionLauncher,
  createSessionLauncher,
} from './session-launcher.js';

export const DEFAULT_HANDOFF_SUMMARY_PROMPT = [
  'Summarize the current session state for handoff to a fresh session.',
  'Include: (1) the goal, (2) changes made so far, (3) current blockers or',
  'test status, and (4) the exact next steps to continue.',
].join(' ');

/** Machine-readable error codes thrown by `AgyExecutor`. */
export type AgyExecutorErrorCode =
  | 'INVALID_CWD'
  | 'AGY_NOT_FOUND'
  | 'REQUEST_ABORTED'
  | 'COMMAND_TIMEOUT'
  | 'OUTPUT_TOO_LARGE'
  | 'AGY_EXEC_ERROR'
  | 'INVALID_HANDOFF_OUTPUT';

/** Structured error thrown when executing an `agy` CLI command fails. */
export class AgyExecutorError extends Error {
  readonly code: AgyExecutorErrorCode;

  constructor(code: AgyExecutorErrorCode, message: string) {
    super(message);
    this.name = 'AgyExecutorError';
    this.code = code;
  }
}

/** Configuration options for `AgyExecutor`. */
export interface AgyExecutorOptions {
  agyBin?: string;
  commandRunner?: CommandRunner;
  launchSession?: SessionLauncher;
  timeoutMs?: number;
  maxBufferBytes?: number;
  generateId?: () => string;
}

/** Input payload for `AgyExecutor.reply`. */
export interface AgyReplyInput {
  sessionId: string;
  cwd: string;
  message: string;
  signal?: AbortSignal;
}

/** Result returned by `AgyExecutor.reply`. */
export interface AgyReplyResult {
  output?: string;
}

/** Input payload for `AgyExecutor.handoff`. */
export interface AgyHandoffInput {
  parentSession: SessionState;
  targetCwd?: string;
  prompt?: string;
  signal?: AbortSignal;
}

/** Result returned by `AgyExecutor.handoff`. */
export interface AgyHandoffResult {
  childSessionId: string;
  targetCwd: string;
  summary: string;
}

/** Parsed text and optional session ID extracted from `agy` JSON output. */
export interface ParsedAgyJsonOutput {
  text?: string;
  sessionId?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractStringField(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

const EXPLICIT_SESSION_ID_KEYS = [
  'session_id',
  'conversation_id',
  'sessionId',
  'conversationId',
] as const;

const FALLBACK_SESSION_ID_KEYS = ['id'] as const;

function extractValidSessionId(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value !== 'string') {
      continue;
    }
    const parsed = sessionIdSchema.safeParse(value);
    if (parsed.success) {
      return parsed.data;
    }
  }
  return undefined;
}

function extractTextFromObject(
  obj: Record<string, unknown>,
): string | undefined {
  return extractStringField(obj, [
    'summary',
    'response',
    'result',
    'output',
    'text',
    'message',
    'content',
  ]);
}

interface DetailedParsedObject {
  text?: string;
  explicitSessionId?: string;
  fallbackSessionId?: string;
}

function parseJsonObjectDetailed(
  obj: Record<string, unknown>,
): DetailedParsedObject {
  const nestedCandidates: Array<Record<string, unknown>> = [obj];
  if (isPlainObject(obj.result)) {
    nestedCandidates.push(obj.result);
  }
  if (isPlainObject(obj.data)) {
    nestedCandidates.push(obj.data);
  }

  let explicitSessionId: string | undefined;
  let fallbackSessionId: string | undefined;
  let text: string | undefined;
  for (const candidate of nestedCandidates) {
    explicitSessionId ??= extractValidSessionId(
      candidate,
      EXPLICIT_SESSION_ID_KEYS,
    );
    fallbackSessionId ??= extractValidSessionId(
      candidate,
      FALLBACK_SESSION_ID_KEYS,
    );
    text ??= extractTextFromObject(candidate);
  }

  return { text, explicitSessionId, fallbackSessionId };
}

function parseJsonObjectOutput(
  obj: Record<string, unknown>,
): ParsedAgyJsonOutput {
  const { text, explicitSessionId, fallbackSessionId } =
    parseJsonObjectDetailed(obj);
  const sessionId = explicitSessionId ?? fallbackSessionId;

  const parsed: ParsedAgyJsonOutput = {};
  if (text !== undefined) {
    parsed.text = text;
  }
  if (sessionId !== undefined) {
    parsed.sessionId = sessionId;
  }
  return parsed;
}

/**
 * Parses `agy --output-format json` stdout, supporting single JSON objects,
 * NDJSON streams (using the last valid JSON object), nested `result`/`data`
 * objects, and plain-text fallback.
 */
export function parseAgyJsonOutput(stdout: string): ParsedAgyJsonOutput {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return {};
  }

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isPlainObject(parsed)) {
      return parseJsonObjectOutput(parsed);
    }
    if (typeof parsed === 'string' && parsed.trim().length > 0) {
      return { text: parsed.trim() };
    }
  } catch {
    // Fall through to NDJSON / plain-text parsing.
  }

  const lines = trimmed.split(/\r?\n/);
  let sawJsonObject = false;
  let text: string | undefined;
  let explicitSessionId: string | undefined;
  let fallbackSessionId: string | undefined;

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? '';
    if (line.length === 0) {
      continue;
    }
    try {
      const parsedLine = JSON.parse(line) as unknown;
      if (isPlainObject(parsedLine)) {
        sawJsonObject = true;
        const extracted = parseJsonObjectDetailed(parsedLine);
        text ??= extracted.text;
        explicitSessionId ??= extracted.explicitSessionId;
        fallbackSessionId ??= extracted.fallbackSessionId;
        if (text !== undefined && explicitSessionId !== undefined) {
          break;
        }
      }
    } catch {
      // Continue scanning earlier lines.
    }
  }

  if (sawJsonObject) {
    const sessionId = explicitSessionId ?? fallbackSessionId;
    const accumulated: ParsedAgyJsonOutput = {};
    if (text !== undefined) {
      accumulated.text = text;
    }
    if (sessionId !== undefined) {
      accumulated.sessionId = sessionId;
    }
    return accumulated;
  }

  return { text: trimmed };
}

/**
 * Builds the summary prompt sent to the parent session during handoff,
 * preserving the structured 4-part summary instructions when optional custom
 * instructions are provided.
 */
export function buildHandoffSummaryPrompt(additionalPrompt?: string): string {
  const trimmed = additionalPrompt?.trim();
  if (!trimmed) {
    return DEFAULT_HANDOFF_SUMMARY_PROMPT;
  }
  return [
    DEFAULT_HANDOFF_SUMMARY_PROMPT,
    '',
    'Additional handoff instructions:',
    trimmed,
  ].join('\n');
}

/**
 * Builds the initial seed prompt passed to the newly spawned handoff child
 * session.
 */
export function buildHandoffChildPrompt(
  parentSession: SessionState,
  summary: string,
  additionalPrompt?: string,
): string {
  const lines = [
    `Continuing work handed off from session "${parentSession.title}" (${parentSession.id}).`,
    `Previous working directory: ${parentSession.cwd}`,
  ];
  if (parentSession.branch !== undefined) {
    lines.push(`Branch: ${parentSession.branch}`);
  }
  lines.push('', 'Handoff summary:', summary);
  const trimmed = additionalPrompt?.trim();
  if (trimmed) {
    lines.push('', 'Additional handoff instructions:', trimmed);
  }
  return lines.join('\n');
}

async function assertValidDirectory(
  dirPath: string,
  label: string,
  requireAbsolute = false,
): Promise<string> {
  try {
    return await validateDirectory(dirPath, { label, requireAbsolute });
  } catch (error) {
    if (error instanceof DirectoryValidationError) {
      throw new AgyExecutorError('INVALID_CWD', error.message);
    }
    throw error;
  }
}

function validateCliSessionId(sessionId: string): string {
  const parsed = sessionIdSchema.safeParse(sessionId);
  if (!parsed.success) {
    const message =
      parsed.error.issues[0]?.message ?? 'Session ID is invalid for CLI args';
    throw new AgyExecutorError('AGY_EXEC_ERROR', message);
  }
  return parsed.data;
}

function mapLaunchErrorToAgyError(error: SessionLaunchError): AgyExecutorError {
  if (error.code === 'INVALID_CWD') {
    return new AgyExecutorError('INVALID_CWD', error.message);
  }
  if (error.statusCode === 503) {
    return new AgyExecutorError('AGY_NOT_FOUND', error.message);
  }
  return new AgyExecutorError('AGY_EXEC_ERROR', error.message);
}

function mapAgyFailureToError(
  failure: RunCommandFailure,
  agyBin: string,
  context: string,
): AgyExecutorError {
  switch (failure.kind) {
    case 'aborted':
      return new AgyExecutorError('REQUEST_ABORTED', `${context} aborted`);
    case 'timeout':
      return new AgyExecutorError('COMMAND_TIMEOUT', `${context} timed out`);
    case 'max_buffer':
      return new AgyExecutorError(
        'OUTPUT_TOO_LARGE',
        `${context} exceeded maximum output buffer`,
      );
    case 'not_found':
      return new AgyExecutorError(
        'AGY_NOT_FOUND',
        `agy executable "${agyBin}" was not found`,
      );
    case 'exit_error':
    case 'spawn_error': {
      const detail = failure.stderr.trim() || failure.message;
      return new AgyExecutorError(
        'AGY_EXEC_ERROR',
        `${context} failed: ${detail}`,
      );
    }
  }
}

/**
 * Safely executes `agy` CLI reply and handoff workflows via `execFile`
 * without shell interpolation.
 */
export class AgyExecutor {
  private readonly agyBin: string;
  private readonly commandRunner: CommandRunner;
  private readonly launchSession: SessionLauncher;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly generateId: () => string;

  constructor(options: AgyExecutorOptions = {}) {
    this.agyBin = resolveAgyBin(options.agyBin);
    this.commandRunner = options.commandRunner ?? execFileCommandRunner;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_AGY_COMMAND_TIMEOUT_MS;
    this.maxBufferBytes =
      options.maxBufferBytes ?? DEFAULT_AGY_MAX_BUFFER_BYTES;
    this.generateId = options.generateId ?? (() => crypto.randomUUID());
    this.launchSession =
      options.launchSession ??
      createSessionLauncher({
        agyBin: this.agyBin,
        generateId: this.generateId,
      });
  }

  /** Sends a quick-reply message to an existing `agy` conversation. */
  async reply(input: AgyReplyInput): Promise<AgyReplyResult> {
    if (input.signal?.aborted) {
      throw new AgyExecutorError('REQUEST_ABORTED', 'Reply request aborted');
    }

    const sessionId = validateCliSessionId(input.sessionId);
    const resolvedCwd = await assertValidDirectory(input.cwd, 'Session cwd');

    const result = await this.commandRunner(
      this.agyBin,
      ['--conversation', sessionId, '-p', input.message],
      {
        cwd: resolvedCwd,
        timeoutMs: this.timeoutMs,
        maxBufferBytes: this.maxBufferBytes,
        signal: input.signal,
      },
    );
    if (!result.ok) {
      throw mapAgyFailureToError(result, this.agyBin, 'agy reply');
    }

    const trimmedOutput = result.stdout.trim();
    return trimmedOutput.length > 0 ? { output: trimmedOutput } : {};
  }

  /**
   * Summarizes `parentSession` via `agy` and launches a new child session in
   * `targetCwd` (defaulting to `parentSession.cwd`) seeded with the summary.
   */
  async handoff(input: AgyHandoffInput): Promise<AgyHandoffResult> {
    if (input.signal?.aborted) {
      throw new AgyExecutorError('REQUEST_ABORTED', 'Handoff request aborted');
    }

    const parentId = validateCliSessionId(input.parentSession.id);
    const resolvedParentCwd = await assertValidDirectory(
      input.parentSession.cwd,
      'Session cwd',
    );
    const resolvedTargetCwd =
      input.targetCwd !== undefined
        ? await assertValidDirectory(input.targetCwd, 'targetCwd', true)
        : resolvedParentCwd;

    const summaryPrompt = buildHandoffSummaryPrompt(input.prompt);
    const summaryRes = await this.commandRunner(
      this.agyBin,
      [
        '--conversation',
        parentId,
        '-p',
        summaryPrompt,
        '--output-format',
        'json',
      ],
      {
        cwd: resolvedParentCwd,
        timeoutMs: this.timeoutMs,
        maxBufferBytes: this.maxBufferBytes,
        signal: input.signal,
      },
    );
    if (!summaryRes.ok) {
      throw mapAgyFailureToError(
        summaryRes,
        this.agyBin,
        'agy handoff summary',
      );
    }

    const parsedSummary = parseAgyJsonOutput(summaryRes.stdout);
    const summary = parsedSummary.text?.trim() ?? '';
    if (summary.length === 0) {
      throw new AgyExecutorError(
        'INVALID_HANDOFF_OUTPUT',
        'agy handoff summary returned empty output',
      );
    }

    if (input.signal?.aborted) {
      throw new AgyExecutorError('REQUEST_ABORTED', 'Handoff request aborted');
    }

    const childSeedPrompt = buildHandoffChildPrompt(
      input.parentSession,
      summary,
      input.prompt,
    );
    let candidateId = this.generateId();
    if (candidateId === parentId) {
      candidateId = crypto.randomUUID();
    }

    let launched: Awaited<ReturnType<SessionLauncher>>;
    try {
      launched = await this.launchSession({
        cwd: resolvedTargetCwd,
        prompt: childSeedPrompt,
        sessionId: candidateId,
      });
    } catch (error) {
      if (error instanceof SessionLaunchError) {
        throw mapLaunchErrorToAgyError(error);
      }
      throw error;
    }

    return {
      childSessionId:
        launched.sessionId !== parentId ? launched.sessionId : candidateId,
      targetCwd: resolvedTargetCwd,
      summary,
    };
  }
}
