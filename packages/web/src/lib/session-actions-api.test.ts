import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SessionEndpointError,
  fetchSessionDiff,
  postSessionReply,
} from './session-actions-api.js';

describe('session-actions-api', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches and validates session diff response', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          sessionId: 's-1',
          diff: 'diff --git a/a.ts b/a.ts\n+console.log(1);',
          dirtyFiles: ['a.ts'],
          untrackedFiles: [{ path: 'b.ts', content: 'export const x = 1;' }],
        }),
        { status: 200 },
      ),
    );

    const result = await fetchSessionDiff('s-1', {
      baseUrl: 'http://127.0.0.1:4099',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4099/api/sessions/s-1/diff',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(result.dirtyFiles).toEqual(['a.ts']);
    expect(result.untrackedFiles).toHaveLength(1);
  });

  it('classifies 404/501 responses as SessionEndpointError.isUnavailable', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Not implemented', code: 'NYI' }), {
        status: 501,
      }),
    );

    await expect(fetchSessionDiff('s-1')).rejects.toMatchObject({
      name: 'SessionEndpointError',
      status: 501,
      code: 'NYI',
      isUnavailable: true,
    });
  });

  it('validates reply request and parses response', async () => {
    await expect(postSessionReply('s-1', { message: '   ' })).rejects.toThrow();

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          sessionId: 's-1',
          repliedAt: 1_700_000_000_000,
        }),
        { status: 200 },
      ),
    );

    const response = await postSessionReply('s-1', {
      message: 'Fix the failing test',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/s-1/reply',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(response.ok).toBe(true);
    expect(response.repliedAt).toBe(1_700_000_000_000);
  });

  it('throws ZodError when server returns invalid payload', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ unexpected: true }), { status: 200 }),
    );
    await expect(fetchSessionDiff('s-1')).rejects.toThrow();
    expect(new SessionEndpointError('err', { status: 500 }).isUnavailable).toBe(
      false,
    );
  });
});
