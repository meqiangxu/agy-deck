import { describe, expect, it } from 'vitest';
import { getDefaultDaemonConfig } from './index.js';

describe('getDefaultDaemonConfig', () => {
  it('returns the default daemon host, port, and base URL', () => {
    expect(getDefaultDaemonConfig()).toEqual({
      host: '127.0.0.1',
      port: 4099,
      baseUrl: 'http://127.0.0.1:4099',
    });
  });
});
