import type { Readable, Writable } from 'node:stream';
import { type IngestStatusRequest, type SessionStatus } from '@agy-deck/shared';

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
