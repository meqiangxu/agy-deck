import { afterEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { type DaemonServer } from './server.js';

const mockStop = vi.fn<() => Promise<void>>();
const mockStart = vi.fn<
  () => Promise<{
    host: string;
    port: number;
    baseUrl: string;
    wsUrl: string;
  }>
>();

vi.mock('./server.js', () => ({
  createDaemonServer: (): DaemonServer =>
    ({
      start: mockStart,
      stop: mockStop,
    }) as unknown as DaemonServer,
}));

const { startDaemonFromCli } = await import('./cli.js');

afterEach(() => {
  vi.restoreAllMocks();
  mockStart.mockReset();
  mockStop.mockReset();
});

function setupCliMocks(): {
  handlers: Map<string, () => void>;
  exitSpy: MockInstance;
  logSpy: MockInstance;
  errorSpy: MockInstance;
} {
  mockStart.mockResolvedValue({
    host: '127.0.0.1',
    port: 4099,
    baseUrl: 'http://127.0.0.1:4099',
    wsUrl: 'ws://127.0.0.1:4099/ws',
  });
  mockStop.mockResolvedValue(undefined);

  const handlers = new Map<string, () => void>();
  vi.spyOn(process, 'once').mockImplementation(((
    event: string,
    listener: () => void,
  ) => {
    handlers.set(event, listener);
    return process;
  }) as typeof process.once);

  const exitSpy = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never);
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const errorSpy = vi
    .spyOn(console, 'error')
    .mockImplementation(() => undefined);

  return { handlers, exitSpy, logSpy, errorSpy };
}

describe('startDaemonFromCli', () => {
  it('starts server, logs URLs, and handles SIGINT shutdown', async () => {
    const { handlers, exitSpy, logSpy } = setupCliMocks();
    await startDaemonFromCli();

    expect(logSpy).toHaveBeenCalledWith(
      '[daemon] Listening on http://127.0.0.1:4099 ' +
        '(WebSocket: ws://127.0.0.1:4099/ws)',
    );
    expect(handlers.has('SIGINT')).toBe(true);
    expect(handlers.has('SIGTERM')).toBe(true);

    handlers.get('SIGINT')?.();
    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(0);
    });
    expect(mockStop).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(
      '[daemon] Received SIGINT, shutting down...',
    );
  });

  it('handles SIGTERM shutdown and ignores duplicate signals', async () => {
    const { handlers, exitSpy, logSpy } = setupCliMocks();
    await startDaemonFromCli();

    handlers.get('SIGTERM')?.();
    handlers.get('SIGINT')?.();

    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(0);
    });
    expect(mockStop).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(
      '[daemon] Received SIGTERM, shutting down...',
    );
  });

  it('logs error and exits with code 1 when server.stop() rejects', async () => {
    const { handlers, exitSpy, errorSpy } = setupCliMocks();
    mockStop.mockRejectedValueOnce(new Error('stop failed'));
    await startDaemonFromCli();

    handlers.get('SIGINT')?.();
    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
    expect(errorSpy).toHaveBeenCalledWith(
      '[daemon] Error during shutdown:',
      expect.any(Error),
    );
  });
});
