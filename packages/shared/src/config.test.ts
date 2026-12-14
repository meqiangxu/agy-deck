import { describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAEMON_WS_PATH,
  DEFAULT_GIT_PROBE_INTERVAL_MS,
  DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS,
  DEFAULT_STATUS_REPORT_TIMEOUT_MS,
  getApprovalDecidePath,
  getDaemonBaseUrl,
  getDaemonWsUrl,
  getSessionArchivePath,
  getSessionDiffPath,
  getSessionHandoffPath,
  getSessionReplyPath,
  normalizeTimestampMs,
} from './config.js';

describe('daemon config constants', () => {
  it('exposes PRD default host, port, path, and timeouts', () => {
    expect(DEFAULT_DAEMON_HOST).toBe('127.0.0.1');
    expect(DEFAULT_DAEMON_PORT).toBe(4099);
    expect(DEFAULT_DAEMON_WS_PATH).toBe('/ws');
    expect(DEFAULT_STATUS_REPORT_TIMEOUT_MS).toBe(200);
    expect(DEFAULT_APPROVAL_TIMEOUT_MS).toBe(300_000);
    expect(DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS).toBe(15_000);
    expect(DEFAULT_GIT_PROBE_INTERVAL_MS).toBe(5_000);
  });

  it('exposes expected API route patterns', () => {
    expect(API_ROUTES).toEqual({
      ingestStatus: '/api/ingest/status',
      approvalsWait: '/api/approvals/wait',
      approvalDecide: '/api/approvals/:id/decide',
      sessions: '/api/sessions',
      sessionDiff: '/api/sessions/:id/diff',
      sessionReply: '/api/sessions/:id/reply',
      sessionHandoff: '/api/sessions/:id/handoff',
      sessionArchive: '/api/sessions/:id/archive',
      debugMock: '/api/debug/mock',
      ws: '/ws',
    });
  });
});

describe('getDaemonBaseUrl', () => {
  it('returns the default daemon base URL', () => {
    expect(getDaemonBaseUrl()).toBe('http://127.0.0.1:4099');
  });

  it('trims whitespace around a valid host and formats custom port', () => {
    expect(getDaemonBaseUrl('  localhost ', 5000)).toBe(
      'http://localhost:5000',
    );
  });

  it('supports bracketed and bare IPv6 hosts and rejects host:port', () => {
    expect(getDaemonBaseUrl('::1')).toBe('http://[::1]:4099');
    expect(getDaemonBaseUrl('[::1]', 5000)).toBe('http://[::1]:5000');
    expect(() => getDaemonBaseUrl('127.0.0.1:4099')).toThrow(RangeError);
  });

  it('rejects empty hosts or hosts with whitespace or URL delimiters', () => {
    expect(() => getDaemonBaseUrl('')).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('   ')).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('http://127.0.0.1')).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('127.0.0.1/path')).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('local host')).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('user@127.0.0.1')).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('127.0.0.1?x=1')).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('127.0.0.1#frag')).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('127.0.0.1\\path')).toThrow(RangeError);
  });

  it('rejects invalid port numbers', () => {
    expect(() => getDaemonBaseUrl('127.0.0.1', 0)).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('127.0.0.1', -1)).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('127.0.0.1', 65536)).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('127.0.0.1', 4099.5)).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('127.0.0.1', Number.NaN)).toThrow(RangeError);
  });
});

describe('getDaemonWsUrl', () => {
  it('returns the default WebSocket URL', () => {
    expect(getDaemonWsUrl()).toBe('ws://127.0.0.1:4099/ws');
  });

  it('formats custom host, port, and path', () => {
    expect(getDaemonWsUrl(' localhost ', 8080, '/events')).toBe(
      'ws://localhost:8080/events',
    );
    expect(getDaemonWsUrl('127.0.0.1', 4099, '/')).toBe('ws://127.0.0.1:4099/');
  });

  it('rejects invalid host or port via base URL validation', () => {
    expect(() => getDaemonWsUrl('')).toThrow(RangeError);
    expect(() => getDaemonWsUrl('127.0.0.1', 0)).toThrow(RangeError);
  });

  it('rejects malformed WebSocket paths', () => {
    expect(() => getDaemonWsUrl('127.0.0.1', 4099, '')).toThrow(RangeError);
    expect(() => getDaemonWsUrl('127.0.0.1', 4099, 'ws')).toThrow(RangeError);
    expect(() => getDaemonWsUrl('127.0.0.1', 4099, ' /ws')).toThrow(RangeError);
    expect(() => getDaemonWsUrl('127.0.0.1', 4099, '/ws test')).toThrow(
      RangeError,
    );
    expect(() => getDaemonWsUrl('127.0.0.1', 4099, '//ws')).toThrow(RangeError);
    expect(() => getDaemonWsUrl('127.0.0.1', 4099, '/http://x')).toThrow(
      RangeError,
    );
    expect(() => getDaemonWsUrl('127.0.0.1', 4099, '/ws?a=1')).toThrow(
      RangeError,
    );
    expect(() => getDaemonWsUrl('127.0.0.1', 4099, '/ws#hash')).toThrow(
      RangeError,
    );
    expect(() => getDaemonWsUrl('127.0.0.1', 4099, '/ws\\bad')).toThrow(
      RangeError,
    );
  });
});

describe('route path builders', () => {
  it('builds encoded paths for approval and session endpoints', () => {
    expect(getApprovalDecidePath('req-1')).toBe('/api/approvals/req-1/decide');
    expect(getApprovalDecidePath('  req-1\t')).toBe(
      '/api/approvals/req-1/decide',
    );
    expect(getSessionDiffPath('sess/1')).toBe('/api/sessions/sess%2F1/diff');
    expect(getSessionDiffPath('  sess/1  ')).toBe(
      '/api/sessions/sess%2F1/diff',
    );
    expect(getSessionReplyPath(' sess-2 ')).toBe('/api/sessions/sess-2/reply');
    expect(getSessionHandoffPath('\tsess 3\n')).toBe(
      '/api/sessions/sess%203/handoff',
    );
    expect(getSessionArchivePath('  sess-4  ')).toBe(
      '/api/sessions/sess-4/archive',
    );
  });

  it('rejects empty or whitespace-only route parameters', () => {
    expect(() => getApprovalDecidePath('')).toThrow(RangeError);
    expect(() => getSessionDiffPath('   ')).toThrow(RangeError);
    expect(() => getSessionReplyPath('')).toThrow(RangeError);
    expect(() => getSessionHandoffPath('  ')).toThrow(RangeError);
    expect(() => getSessionArchivePath('')).toThrow(RangeError);
  });
});

describe('normalizeTimestampMs', () => {
  it('converts Unix-seconds timestamps in [1e9, 1e11) to milliseconds', () => {
    expect(normalizeTimestampMs(1_000_000_000)).toBe(1_000_000_000_000);
    expect(normalizeTimestampMs(1_700_000_000)).toBe(1_700_000_000_000);
    expect(normalizeTimestampMs(9_999_999_999)).toBe(9_999_999_999_000);
    expect(normalizeTimestampMs(99_999_999_999)).toBe(99_999_999_999_000);
  });

  it('preserves millisecond timestamps and small synthetic values', () => {
    expect(normalizeTimestampMs(0)).toBe(0);
    expect(normalizeTimestampMs(100_000)).toBe(100_000);
    expect(normalizeTimestampMs(999_999_999)).toBe(999_999_999);
    expect(normalizeTimestampMs(100_000_000_000)).toBe(100_000_000_000);
    expect(normalizeTimestampMs(1_700_000_000_000)).toBe(1_700_000_000_000);
  });
});
