import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiErrorResponseSchema } from '@agy-deck/shared';
import { createApp } from './app.js';
import { DaemonDatabase } from './db.js';
import { DaemonStore } from './store.js';

const openDbs: DaemonDatabase[] = [];

function createTestApp(): {
  app: ReturnType<typeof createApp>;
  store: DaemonStore;
} {
  const db = new DaemonDatabase(':memory:');
  openDbs.push(db);
  const store = new DaemonStore({ db, now: () => 1_000 });
  const app = createApp(store);
  return { app, store };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of openDbs.splice(0)) {
    db.close();
  }
});

describe('createApp', () => {
  it('returns 200 on GET /health', async () => {
    const { app } = createTestApp();
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('returns 404 ApiErrorResponse on unknown routes', async () => {
    const { app } = createTestApp();
    const res = await app.request('/api/does-not-exist');
    expect(res.status).toBe(404);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.code).toBe('NOT_FOUND');
  });

  it('returns 500 ApiErrorResponse when a handler throws', async () => {
    const { app, store } = createTestApp();
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    vi.spyOn(store, 'getSnapshot').mockImplementation(() => {
      throw new Error('boom');
    });

    const res = await app.request('/api/sessions');
    expect(res.status).toBe(500);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(errorSpy).toHaveBeenCalledWith(
      '[daemon] Unhandled HTTP error:',
      expect.any(Error),
    );
  });

  it('handles CORS preflight for loopback and non-loopback origins', async () => {
    const { app } = createTestApp();
    const loopbackOrigins = [
      'http://127.0.0.1:5173',
      'http://localhost:3000',
      'http://[::1]:5173',
    ];

    for (const origin of loopbackOrigins) {
      const res = await app.request('/api/sessions', {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'POST',
        },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
      const allowMethods =
        res.headers.get('access-control-allow-methods') ?? '';
      expect(allowMethods).toContain('GET');
      expect(allowMethods).toContain('POST');
      expect(allowMethods).toContain('OPTIONS');
    }

    const blocked = await app.request('/api/sessions', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://evil.com',
        'access-control-request-method': 'GET',
      },
    });
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get('access-control-allow-origin')).toBeNull();
    const body = apiErrorResponseSchema.parse(await blocked.json());
    expect(body.code).toBe('FORBIDDEN');
  });

  it('rejects whitespace-only session ID on POST /api/sessions/:id/archive', async () => {
    const { app } = createTestApp();
    const res = await app.request('/api/sessions/%20%20/archive', {
      method: 'POST',
    });
    expect(res.status).toBe(400);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.code).toBe('VALIDATION_ERROR');
  });
});
