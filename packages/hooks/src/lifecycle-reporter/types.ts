import type { Readable, Writable } from 'node:stream';
import { type IngestStatusRequest } from '@agy-deck/shared';
import { type StatusTransport } from '../status-reporter/types.js';

/** Native Antigravity lifecycle hook events handled by lifecycle-reporter. */
export const LIFECYCLE_HOOK_EVENTS = [
  'SessionStart',
  'PreInvocation',
  'PostInvocation',
  'PostToolUse',
  'Stop',
] as const;

/** Union of supported lifecycle hook event names. */
export type LifecycleHookEvent = (typeof LIFECYCLE_HOOK_EVENTS)[number];

/** Parsed result of a lifecycle hook stdin payload. */
export interface ParsedLifecycleInput {
  eventName?: string;
  protojsonOutput: string;
  ingestPayload: IngestStatusRequest | null;
}

/** Options for {@link runLifecycleReporter}. */
export interface LifecycleReporterOptions {
  stdin?: Readable;
  stdout?: Writable;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  baseUrl?: string;
  timeoutMs?: number;
  stdinTimeoutMs?: number;
  maxStdinBytes?: number;
  signal?: AbortSignal;
  transport?: StatusTransport;
}

/** Result returned by {@link runLifecycleReporter}. */
export interface LifecycleReporterResult {
  stdoutText: string;
  posted: boolean;
  parsed: ParsedLifecycleInput;
}
