import { describe, expect, it } from 'vitest';
import { getDefaultApiBaseUrl, getDefaultWsUrl } from './index.js';

describe('default daemon endpoints', () => {
  it('resolves the default daemon base URL from shared', () => {
    expect(getDefaultApiBaseUrl()).toBe('http://127.0.0.1:4099');
  });

  it('resolves the default daemon WebSocket URL from shared', () => {
    expect(getDefaultWsUrl()).toBe('ws://127.0.0.1:4099/ws');
  });
});
