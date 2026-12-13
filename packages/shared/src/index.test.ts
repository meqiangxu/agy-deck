import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  getDaemonBaseUrl,
} from './index.js';

describe('getDaemonBaseUrl', () => {
  it('returns the default daemon base URL', () => {
    expect(DEFAULT_DAEMON_HOST).toBe('127.0.0.1');
    expect(DEFAULT_DAEMON_PORT).toBe(4099);
    expect(getDaemonBaseUrl()).toBe('http://127.0.0.1:4099');
  });

  it('trims whitespace around a valid host and formats custom port', () => {
    expect(getDaemonBaseUrl('  localhost ', 5000)).toBe(
      'http://localhost:5000',
    );
  });

  it('rejects empty hosts or hosts containing whitespace or URL delimiters', () => {
    expect(() => getDaemonBaseUrl('')).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('   ')).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('http://127.0.0.1')).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('127.0.0.1/path')).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('local host')).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('user@127.0.0.1')).toThrow(RangeError);
  });

  it('rejects invalid port numbers', () => {
    expect(() => getDaemonBaseUrl('127.0.0.1', 0)).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('127.0.0.1', 65536)).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('127.0.0.1', 4099.5)).toThrow(RangeError);
    expect(() => getDaemonBaseUrl('127.0.0.1', Number.NaN)).toThrow(RangeError);
  });
});
