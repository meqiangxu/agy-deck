import {
  type ApprovalWaitResponse,
  type HookDecisionOutput,
} from '@agy-deck/shared';
import { APPROVAL_FALLBACK_MODES, type ApprovalFallbackMode } from './types.js';

const FALLBACK_MODE_SET: ReadonlySet<string> = new Set(APPROVAL_FALLBACK_MODES);

/**
 * Resolves the safe fallback mode from explicit options or
 * `AGY_DECK_APPROVAL_FALLBACK`, defaulting to `'allow'` (fail-open).
 */
export function resolveApprovalFallbackMode(options?: {
  fallbackMode?: ApprovalFallbackMode;
  env?: NodeJS.ProcessEnv;
}): ApprovalFallbackMode {
  if (
    options?.fallbackMode !== undefined &&
    FALLBACK_MODE_SET.has(options.fallbackMode)
  ) {
    return options.fallbackMode;
  }

  const rawEnv = (options?.env ?? process.env).AGY_DECK_APPROVAL_FALLBACK;
  if (typeof rawEnv === 'string') {
    const normalized = rawEnv.trim().toLowerCase();
    if (FALLBACK_MODE_SET.has(normalized)) {
      return normalized as ApprovalFallbackMode;
    }
  }

  return 'allow';
}

/**
 * Builds the {@link HookDecisionOutput} for a given fallback mode, or `null`
 * when `'passthrough'` mode should yield control back to the terminal prompt.
 */
export function buildFallbackDecision(
  mode: ApprovalFallbackMode,
  reason: string,
): HookDecisionOutput | null {
  switch (mode) {
    case 'allow':
      return { decision: 'allow' };
    case 'deny': {
      const trimmedReason = reason.trim();
      return {
        decision: 'deny',
        reason:
          trimmedReason.length > 0
            ? trimmedReason
            : 'Approval daemon unavailable',
      };
    }
    case 'passthrough':
      return null;
  }
}

/**
 * Converts a validated daemon {@link ApprovalWaitResponse} into the Antigravity
 * `PreToolUse` {@link HookDecisionOutput} payload.
 */
export function toHookDecisionOutput(
  response: ApprovalWaitResponse,
): HookDecisionOutput {
  if (response.decision === 'allow') {
    return { decision: 'allow' };
  }

  const trimmedReason = response.reason?.trim();
  if (trimmedReason && trimmedReason.length > 0) {
    return { decision: 'deny', reason: trimmedReason };
  }

  if (response.status === 'timeout') {
    return { decision: 'deny', reason: 'Approval request timed out' };
  }

  return { decision: 'deny' };
}

/** Serializes a {@link HookDecisionOutput} as a single-line JSON string. */
export function serializeHookDecisionOutput(
  output: HookDecisionOutput,
): string {
  return JSON.stringify(output);
}
