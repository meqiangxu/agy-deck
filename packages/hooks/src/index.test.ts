import { describe, expect, it } from 'vitest';
import {
  APPROVAL_FALLBACK_MODES,
  resolveDaemonEndpoint,
  resolveDaemonRouteEndpoint,
  runApprovalGate,
} from './index.js';

describe('resolveDaemonEndpoint', () => {
  it('resolves an endpoint against the default daemon base URL', () => {
    expect(resolveDaemonEndpoint('/api/ingest/status')).toBe(
      'http://127.0.0.1:4099/api/ingest/status',
    );
  });

  it('normalizes missing leading slashes and supports a custom base URL', () => {
    expect(
      resolveDaemonEndpoint('api/approvals', 'http://127.0.0.1:4100'),
    ).toBe('http://127.0.0.1:4100/api/approvals');
  });

  it('rejects empty, protocol-relative, or absolute URL pathnames', () => {
    expect(() => resolveDaemonEndpoint('')).toThrow(RangeError);
    expect(() => resolveDaemonEndpoint('   ')).toThrow(RangeError);
    expect(() => resolveDaemonEndpoint('//evil.example/api')).toThrow(
      RangeError,
    );
    expect(() => resolveDaemonEndpoint('https://evil.example/api')).toThrow(
      RangeError,
    );
    expect(() =>
      resolveDaemonEndpoint('/api/status', 'ftp://127.0.0.1:4099'),
    ).toThrow(RangeError);
  });

  it('resolves daemon routes from env and exports approval-gate APIs', () => {
    expect(
      resolveDaemonRouteEndpoint('/api/approvals/wait', {
        env: { AGY_DECK_DAEMON_URL: 'http://127.0.0.1:4200' },
      }),
    ).toBe('http://127.0.0.1:4200/api/approvals/wait');
    expect(
      resolveDaemonRouteEndpoint('/api/approvals/wait', {
        env: { AGY_DECK_DAEMON_URL: 'not-a-valid-url' },
      }),
    ).toBe('http://127.0.0.1:4099/api/approvals/wait');
    expect(
      resolveDaemonRouteEndpoint('/api/approvals/wait', {
        env: { AGY_DECK_DAEMON_URL: 'https://evil.example:4099' },
      }),
    ).toBe('http://127.0.0.1:4099/api/approvals/wait');
    expect(APPROVAL_FALLBACK_MODES).toEqual(['allow', 'deny', 'passthrough']);
    expect(typeof runApprovalGate).toBe('function');
  });
});
