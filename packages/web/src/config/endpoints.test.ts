import { getDaemonBaseUrl, getDaemonWsUrl } from '@agy-deck/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getDefaultApiBaseUrl,
  getDefaultWsUrl,
  resolveApiBaseUrl,
  resolveWsUrl,
} from './endpoints.js';

describe('endpoints config', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('returns shared default daemon URLs', () => {
    expect(getDefaultApiBaseUrl()).toBe(getDaemonBaseUrl());
    expect(getDefaultWsUrl()).toBe(getDaemonWsUrl());
    expect(getDefaultApiBaseUrl()).toBe('http://127.0.0.1:4099');
    expect(getDefaultWsUrl()).toBe('ws://127.0.0.1:4099/ws');
  });

  describe('resolveApiBaseUrl', () => {
    it('trims explicit override and strips trailing slashes', () => {
      expect(resolveApiBaseUrl('  http://127.0.0.1:5000///  ')).toBe(
        'http://127.0.0.1:5000',
      );
    });

    it('uses VITE_DAEMON_BASE_URL when override is absent or whitespace', () => {
      vi.stubEnv('VITE_DAEMON_BASE_URL', ' http://127.0.0.1:5100/ ');

      expect(resolveApiBaseUrl()).toBe('http://127.0.0.1:5100');
      expect(resolveApiBaseUrl('   ')).toBe('http://127.0.0.1:5100');
      expect(resolveApiBaseUrl('http://127.0.0.1:5200/')).toBe(
        'http://127.0.0.1:5200',
      );
    });

    it('returns empty string for http and https browser origins', () => {
      vi.stubGlobal('window', {
        location: { protocol: 'http:', host: '127.0.0.1:5173' },
      });
      expect(resolveApiBaseUrl()).toBe('');

      vi.stubGlobal('window', {
        location: { protocol: 'https:', host: 'deck.local:8443' },
      });
      expect(resolveApiBaseUrl()).toBe('');
    });

    it('falls back to default base URL for non-HTTP(S) or no window', () => {
      vi.stubGlobal('window', {
        location: { protocol: 'file:', host: '' },
      });
      expect(resolveApiBaseUrl()).toBe(getDefaultApiBaseUrl());

      vi.stubGlobal('window', undefined);
      expect(resolveApiBaseUrl()).toBe(getDefaultApiBaseUrl());
    });
  });

  describe('resolveWsUrl', () => {
    it('trims explicit override and falls through on whitespace', () => {
      vi.stubGlobal('window', {
        location: { protocol: 'http:', host: '127.0.0.1:5173' },
      });

      expect(resolveWsUrl('  ws://127.0.0.1:6000/ws  ')).toBe(
        'ws://127.0.0.1:6000/ws',
      );
      expect(resolveWsUrl('   ')).toBe('ws://127.0.0.1:5173/ws');
    });

    it('uses VITE_DAEMON_WS_URL and prioritizes explicit override', () => {
      vi.stubEnv('VITE_DAEMON_WS_URL', '  ws://127.0.0.1:6100/ws  ');

      expect(resolveWsUrl()).toBe('ws://127.0.0.1:6100/ws');
      expect(resolveWsUrl('ws://127.0.0.1:6200/ws')).toBe(
        'ws://127.0.0.1:6200/ws',
      );
    });

    it('derives ws or wss URL from http/https window.location', () => {
      vi.stubGlobal('window', {
        location: { protocol: 'http:', host: '127.0.0.1:5173' },
      });
      expect(resolveWsUrl()).toBe('ws://127.0.0.1:5173/ws');

      vi.stubGlobal('window', {
        location: { protocol: 'https:', host: 'deck.local:8443' },
      });
      expect(resolveWsUrl()).toBe('wss://deck.local:8443/ws');
    });

    it('falls back to default WS URL for non-HTTP(S) or no window', () => {
      vi.stubGlobal('window', {
        location: { protocol: 'file:', host: '' },
      });
      expect(resolveWsUrl()).toBe(getDefaultWsUrl());

      vi.stubGlobal('window', undefined);
      expect(resolveWsUrl()).toBe(getDefaultWsUrl());
    });
  });
});
