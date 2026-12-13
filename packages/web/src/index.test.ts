import { describe, expect, it } from 'vitest';
import { getDefaultApiBaseUrl } from './index.js';

describe('getDefaultApiBaseUrl', () => {
  it('resolves the default daemon base URL from shared', () => {
    expect(getDefaultApiBaseUrl()).toBe('http://127.0.0.1:4099');
  });
});
