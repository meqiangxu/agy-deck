import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type SessionState, sessionIdSchema } from '@agy-deck/shared';
import {
  type CommandRunner,
  type RunCommandFailure,
  execFileCommandRunner,
} from './command-runner.js';
import {
  DEFAULT_AGY_BIN,
  DEFAULT_AGY_COMMAND_TIMEOUT_MS,
  DEFAULT_AGY_MAX_BUFFER_BYTES,
} from './config.js';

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

function extractSessionIdFromObject(
  obj: Record<string, unknown>,
): string | undefined {
  const idKeys = [
    'session_id',
    'conversation_id',
    'sessionId',
    'conversationId',
    'id',
  ];
  const candidate = extractStringField(obj, idKeys);
  if (candidate !== undefined) {
    const parsed = sessionIdSchema.safeParse(candidate);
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

function parseJsonObjectOutput(
  obj: Record<string, unknown>,
): ParsedAgyJsonOutput {
  const nestedCandidates: Array<Record<string, unknown>> = [obj];
  if (isPlainObject(obj.result)) {
    nestedCandidates.push(obj.result);
  }
  if (isPlainObject(obj.data)) {
    nestedCandidates.push(obj.data);
  }

  let sessionId: string | undefined;
  let text: string | undefined;
  for (const candidate of nestedCandidates) {
    sessionId ??= extractSessionIdFromObject(candidate);
    text ??= extractTextFromObject(candidate);
  }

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
  let sessionId: string | undefined;

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? '';
    if (line.length === 0) {
      continue;
    }
    try {
      const parsedLine = JSON.parse(line) as unknown;
      if (isPlainObject(parsedLine)) {
        sawJsonObject = true;
        const extracted = parseJsonObjectOutput(parsedLine);
        text ??= extracted.text;
        sessionId ??= extracted.sessionId;
        if (text !== undefined && sessionId !== undefined) {
          break;
        }
      }
    } catch {
      // Continue scanning earlier lines.
    }
  }

  if (sawJsonObject) {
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
 * Builds the initial seed prompt passed to the newly spawned handoff child
 * session.
 */
export function buildHandoffChildPrompt(
  parentSession: SessionState,
  summary: string,
): string {
  const lines = [
    `Continuing work handed off from session "${parentSession.title}" (${parentSession.id}).`,
    `Previous working directory: ${parentSession.cwd}`,
  ];
  if (parentSession.branch !== undefined) {
    lines.push(`Branch: ${parentSession.branch}`);
  }
  lines.push('', 'Handoff summary:', summary);
  return lines.join('\n');
}

async function assertValidDirectory(
  dirPath: string,
  label: string,
): Promise<void> {
  try {
    const stat = await fs.promises.stat(dirPath);
    if (!stat.isDirectory()) {
      throw new AgyExecutorError(
        'INVALID_CWD',
        `${label} is not a directory: "${dirPath}"`,
      );
    }
  } catch (error) {
    if (error instanceof AgyExecutorError) {
      throw error;
    }
    throw new AgyExecutorError(
      'INVALID_CWD',
      `${label} does not exist: "${dirPath}"`,
    );
  }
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
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly generateId: () => string;

  constructor(options: AgyExecutorOptions = {}) {
    const rawBin = (options.agyBin ?? DEFAULT_AGY_BIN).trim();
    if (rawBin.length === 0) {
      throw new RangeError('Invalid agyBin: must not be empty');
    }
    this.agyBin = rawBin;
    this.commandRunner = options.commandRunner ?? execFileCommandRunner;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_AGY_COMMAND_TIMEOUT_MS;
    this.maxBufferBytes =
      options.maxBufferBytes ?? DEFAULT_AGY_MAX_BUFFER_BYTES;
    this.generateId = options.generateId ?? (() => crypto.randomUUID());
  }

  /** Sends a quick-reply message to an existing `agy` conversation. */
  async reply(input: AgyReplyInput): Promise<AgyReplyResult> {
    if (input.signal?.aborted) {
      throw new AgyExecutorError('REQUEST_ABORTED', 'Reply request aborted');
    }

    await assertValidDirectory(input.cwd, 'Session cwd');

    const result = await this.commandRunner(
      this.agyBin,
      ['--conversation', input.sessionId, '-p', input.message],
      {
        cwd: input.cwd,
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

    const effectiveTargetCwd = input.targetCwd ?? input.parentSession.cwd;
    if (input.targetCwd !== undefined && !path.isAbsolute(input.targetCwd)) {
      throw new AgyExecutorError(
        'INVALID_CWD',
        `targetCwd must be an absolute path: "${input.targetCwd}"`,
      );
    }

    await assertValidDirectory(input.parentSession.cwd, 'Session cwd');
    if (effectiveTargetCwd !== input.parentSession.cwd) {
      await assertValidDirectory(effectiveTargetCwd, 'targetCwd');
    }

    const summaryPrompt = input.prompt ?? DEFAULT_HANDOFF_SUMMARY_PROMPT;
    const summaryRes = await this.commandRunner(
      this.agyBin,
      [
        '--conversation',
        input.parentSession.id,
        '-p',
        summaryPrompt,
        '--output-format',
        'json',
      ],
      {
        cwd: input.parentSession.cwd,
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

    const childSeedPrompt = buildHandoffChildPrompt(
      input.parentSession,
      summary,
    );
    const childRes = await this.commandRunner(
      this.agyBin,
      ['-p', childSeedPrompt, '--output-format', 'json'],
      {
        cwd: effectiveTargetCwd,
        timeoutMs: this.timeoutMs,
        maxBufferBytes: this.maxBufferBytes,
        signal: input.signal,
      },
    );
    if (!childRes.ok) {
      throw mapAgyFailureToError(childRes, this.agyBin, 'agy handoff launch');
    }

    const parsedChild = parseAgyJsonOutput(childRes.stdout);
    const extractedId = parsedChild.sessionId;
    const childSessionId =
      extractedId !== undefined && extractedId !== input.parentSession.id
        ? extractedId
        : this.generateId();

    return {
      childSessionId,
      targetCwd: effectiveTargetCwd,
      summary,
    };
  }
}
