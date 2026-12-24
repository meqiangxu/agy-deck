import { type HookDecisionOutput } from '@agy-deck/shared';
import { parseApprovalPayload } from './approval-gate/parse.js';
import {
  buildFallbackDecision,
  isSelfBypassTool,
  resolveApprovalFallbackMode,
  serializeHookDecisionOutput,
  toHookDecisionOutput,
} from './approval-gate/policy.js';
import {
  requestApprovalFromDaemon,
  resolveApprovalEndpoint,
  resolveExplicitApprovalTimeoutMs,
} from './approval-gate/transport.js';
import {
  type ApprovalGateOptions,
  type ApprovalGateResult,
  type ApprovalTransportResult,
} from './approval-gate/types.js';
import { DEFAULT_MAX_STDIN_BYTES, readStdin } from './stdin.js';

export { parseApprovalInput } from './approval-gate/parse.js';
export {
  buildFallbackDecision,
  isSelfBypassTool,
  resolveApprovalFallbackMode,
  serializeHookDecisionOutput,
  toHookDecisionOutput,
} from './approval-gate/policy.js';
export {
  DEFAULT_APPROVAL_TRANSPORT_GRACE_MS,
  DEFAULT_MAX_APPROVAL_RESPONSE_BYTES,
  computeTransportTimeoutMs,
  parseApprovalWaitResponse,
  requestApprovalFromDaemon,
  resolveApprovalEndpoint,
  resolveApprovalTimeoutMs,
  resolveExplicitApprovalTimeoutMs,
} from './approval-gate/transport.js';
export {
  APPROVAL_FALLBACK_MODES,
  type ApprovalFallbackMode,
  type ApprovalGateOptions,
  type ApprovalGateOutcome,
  type ApprovalGateResult,
  type ApprovalTransport,
  type ApprovalTransportErrorCode,
  type ApprovalTransportResult,
} from './approval-gate/types.js';

function writeDecisionToStdout(
  stdout: NodeJS.WritableStream,
  output: HookDecisionOutput | null,
): string {
  if (output === null) {
    return '';
  }
  const line = `${serializeHookDecisionOutput(output)}\n`;
  const ignoreError = (): void => {
    // Ignore async stream errors (e.g., EPIPE) to keep hook non-blocking.
  };
  stdout.once('error', ignoreError);
  try {
    stdout.write(line);
  } catch {
    // Ignore synchronous write errors.
  } finally {
    setImmediate(() => {
      stdout.off('error', ignoreError);
    });
  }
  return line;
}

/**
 * Runs the `PreToolUse` approval-gate pipeline: reads stdin, sends a blocking
 * approval wait request to the daemon, emits Antigravity Hook JSON to stdout,
 * and falls back safely via `AGY_DECK_APPROVAL_FALLBACK` when unavailable.
 */
export async function runApprovalGate(
  options?: ApprovalGateOptions,
): Promise<ApprovalGateResult> {
  const stdin = options?.stdin ?? process.stdin;
  const stdout = options?.stdout ?? process.stdout;
  const env = options?.env ?? process.env;
  const cwd = options?.cwd ?? process.cwd();
  const maxStdinBytes = options?.maxStdinBytes ?? DEFAULT_MAX_STDIN_BYTES;
  const transport = options?.transport ?? requestApprovalFromDaemon;
  const signal = options?.signal;
  const fallbackMode = resolveApprovalFallbackMode({
    ...(options?.fallbackMode !== undefined
      ? { fallbackMode: options.fallbackMode }
      : {}),
    env,
  });

  const emitFallback = (
    request: ApprovalGateResult['request'],
    reason: string,
  ): ApprovalGateResult => {
    const output = buildFallbackDecision(fallbackMode, reason);
    const stdoutText = writeDecisionToStdout(stdout, output);
    return {
      outcome: 'fallback',
      output,
      stdoutText,
      request,
      fallbackMode,
      reason,
    };
  };

  const isAborted = (): boolean => signal?.aborted === true;

  const buildAbortedResult = (
    request: ApprovalGateResult['request'],
  ): ApprovalGateResult => ({
    outcome: 'aborted',
    output: null,
    stdoutText: '',
    request,
    fallbackMode,
  });

  if (isAborted()) {
    return buildAbortedResult(null);
  }

  const rawInput = await readStdin(stdin, maxStdinBytes, signal);
  if (isAborted()) {
    return buildAbortedResult(null);
  }

  const payload = parseApprovalPayload(rawInput, cwd, env);
  const request = payload?.request ?? null;
  if (payload && isSelfBypassTool(payload.toolName)) {
    const output: HookDecisionOutput = { decision: 'allow' };
    const stdoutText = writeDecisionToStdout(stdout, output);
    return {
      outcome: 'decided',
      output,
      stdoutText,
      request,
      fallbackMode,
    };
  }

  if (request === null) {
    return emitFallback(null, 'Invalid or empty PreToolUse hook payload');
  }

  const endpoint = resolveApprovalEndpoint({
    ...(options?.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    env,
  });
  const explicitTimeoutMs = resolveExplicitApprovalTimeoutMs({
    ...(options?.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
    env,
    ...(request.timeoutMs !== undefined
      ? { fallbackTimeoutMs: request.timeoutMs }
      : {}),
  });

  let transportResult: ApprovalTransportResult;
  try {
    transportResult = await transport(request, {
      endpoint,
      env,
      ...(explicitTimeoutMs !== undefined
        ? { timeoutMs: explicitTimeoutMs }
        : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch {
    if (isAborted()) {
      return buildAbortedResult(request);
    }
    return emitFallback(
      request,
      'Approval transport threw an unexpected error',
    );
  }

  if (isAborted()) {
    return buildAbortedResult(request);
  }

  if (!transportResult.ok) {
    if (transportResult.aborted) {
      return buildAbortedResult(request);
    }
    return emitFallback(request, transportResult.reason);
  }

  const { response } = transportResult;
  if (fallbackMode === 'ask' && response.status === 'timeout') {
    return emitFallback(
      request,
      response.reason ?? 'Approval request timed out',
    );
  }
  const output = toHookDecisionOutput(response);
  const stdoutText = writeDecisionToStdout(stdout, output);
  return {
    outcome: 'decided',
    output,
    stdoutText,
    request,
    fallbackMode,
    ...(output.reason !== undefined ? { reason: output.reason } : {}),
  };
}
