import type { Readable, Writable } from 'node:stream';
import {
  type ApprovalWaitRequest,
  type ApprovalWaitResponse,
  type HookDecisionOutput,
} from '@agy-deck/shared';

/** Supported fallback modes when the daemon cannot be reached or fails. */
export const APPROVAL_FALLBACK_MODES = [
  'allow',
  'deny',
  'ask',
  'passthrough',
] as const;

/** Fallback behavior when daemon approval is unavailable. */
export type ApprovalFallbackMode = (typeof APPROVAL_FALLBACK_MODES)[number];

/** High-level outcome of running the approval-gate pipeline. */
export type ApprovalGateOutcome = 'decided' | 'fallback' | 'aborted';

/** Error categories returned by {@link ApprovalTransport}. */
export type ApprovalTransportErrorCode =
  | 'timeout'
  | 'network'
  | 'http_status'
  | 'invalid_response'
  | 'invalid_endpoint';

/** Result of requesting an interactive tool approval from the local daemon. */
export type ApprovalTransportResult =
  | {
      ok: true;
      response: ApprovalWaitResponse;
    }
  | {
      ok: false;
      aborted: true;
    }
  | {
      ok: false;
      aborted: false;
      code: ApprovalTransportErrorCode;
      reason: string;
    };

/** Function signature for sending an approval-wait request to the daemon. */
export type ApprovalTransport = (
  payload: ApprovalWaitRequest,
  options?: {
    endpoint?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    maxResponseBytes?: number;
  },
) => Promise<ApprovalTransportResult>;

/** Options for {@link runApprovalGate}. */
export interface ApprovalGateOptions {
  stdin?: Readable;
  stdout?: Writable;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxStdinBytes?: number;
  fallbackMode?: ApprovalFallbackMode;
  signal?: AbortSignal;
  transport?: ApprovalTransport;
}

/** Structured result returned by {@link runApprovalGate}. */
export interface ApprovalGateResult {
  outcome: ApprovalGateOutcome;
  output: HookDecisionOutput | null;
  stdoutText: string;
  request: ApprovalWaitRequest | null;
  fallbackMode: ApprovalFallbackMode;
  reason?: string;
}
