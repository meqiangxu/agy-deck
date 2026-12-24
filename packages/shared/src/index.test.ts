import { describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  APPROVAL_DECISIONS,
  APPROVAL_STATUSES,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAEMON_WS_PATH,
  DEFAULT_GIT_PROBE_INTERVAL_MS,
  DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS,
  DEFAULT_STATUS_REPORT_TIMEOUT_MS,
  HOOK_DECISIONS,
  RESOLVED_APPROVAL_STATUSES,
  SESSION_STATUSES,
  WS_EVENT_TYPES,
  apiErrorResponseSchema,
  approvalDecideRequestSchema,
  approvalDecideResponseSchema,
  approvalDecisionSchema,
  approvalIdSchema,
  approvalRequestSchema,
  approvalStatusSchema,
  approvalWaitRequestSchema,
  approvalWaitResponseSchema,
  createSessionRequestSchema,
  createSessionResponseSchema,
  debugMockResponseSchema,
  getApprovalDecidePath,
  getDaemonBaseUrl,
  getDaemonWsUrl,
  getSessionArchivePath,
  getSessionDiffPath,
  getSessionHandoffPath,
  getSessionReplyPath,
  getSessionsResponseSchema,
  hookDecisionOutputSchema,
  hookDecisionSchema,
  ingestStatusRequestSchema,
  ingestStatusResponseSchema,
  nonEmptyStringSchema,
  normalizeTimestampMs,
  resolvedApprovalStatusSchema,
  sessionArchiveResponseSchema,
  sessionDiffResponseSchema,
  sessionHandoffRequestSchema,
  sessionHandoffResponseSchema,
  sessionIdSchema,
  sessionReplyRequestSchema,
  sessionReplyResponseSchema,
  sessionStateSchema,
  sessionStatusSchema,
  untrackedFileSchema,
  wsEventSchema,
} from './index.js';

describe('@agy-deck/shared barrel exports', () => {
  it('re-exports config constants and helpers', () => {
    expect(DEFAULT_DAEMON_HOST).toBe('127.0.0.1');
    expect(DEFAULT_DAEMON_PORT).toBe(4099);
    expect(DEFAULT_DAEMON_WS_PATH).toBe('/ws');
    expect(DEFAULT_STATUS_REPORT_TIMEOUT_MS).toBe(200);
    expect(DEFAULT_APPROVAL_TIMEOUT_MS).toBe(300_000);
    expect(DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS).toBe(15_000);
    expect(DEFAULT_GIT_PROBE_INTERVAL_MS).toBe(5_000);
    expect(API_ROUTES.ingestStatus).toBe('/api/ingest/status');
    expect(getDaemonBaseUrl()).toBe('http://127.0.0.1:4099');
    expect(getDaemonWsUrl()).toBe('ws://127.0.0.1:4099/ws');
    expect(getApprovalDecidePath('a1')).toBe('/api/approvals/a1/decide');
    expect(getSessionDiffPath('s1')).toBe('/api/sessions/s1/diff');
    expect(getSessionReplyPath('s1')).toBe('/api/sessions/s1/reply');
    expect(getSessionHandoffPath('s1')).toBe('/api/sessions/s1/handoff');
    expect(getSessionArchivePath('s1')).toBe('/api/sessions/s1/archive');
    expect(normalizeTimestampMs(1_700_000_000)).toBe(1_700_000_000_000);
  });

  it('re-exports model, API, and WS constants and Zod schemas', () => {
    expect(SESSION_STATUSES.length).toBe(6);
    expect(APPROVAL_STATUSES.length).toBe(4);
    expect(RESOLVED_APPROVAL_STATUSES.length).toBe(3);
    expect(APPROVAL_DECISIONS.length).toBe(2);
    expect(HOOK_DECISIONS).toEqual(['allow', 'deny', 'ask']);
    expect(WS_EVENT_TYPES.length).toBe(4);

    for (const schema of [
      nonEmptyStringSchema,
      sessionIdSchema,
      approvalIdSchema,
      sessionStatusSchema,
      sessionStateSchema,
      approvalStatusSchema,
      resolvedApprovalStatusSchema,
      approvalDecisionSchema,
      approvalRequestSchema,
      ingestStatusRequestSchema,
      ingestStatusResponseSchema,
      approvalWaitRequestSchema,
      approvalWaitResponseSchema,
      hookDecisionSchema,
      hookDecisionOutputSchema,
      approvalDecideRequestSchema,
      approvalDecideResponseSchema,
      getSessionsResponseSchema,
      untrackedFileSchema,
      sessionDiffResponseSchema,
      sessionReplyRequestSchema,
      sessionReplyResponseSchema,
      sessionHandoffRequestSchema,
      sessionHandoffResponseSchema,
      sessionArchiveResponseSchema,
      createSessionRequestSchema,
      createSessionResponseSchema,
      debugMockResponseSchema,
      apiErrorResponseSchema,
      wsEventSchema,
    ]) {
      expect(typeof schema.safeParse).toBe('function');
    }
  });
});
