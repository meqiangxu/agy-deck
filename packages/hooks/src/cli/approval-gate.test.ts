import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as approvalGateModule from '../approval-gate.js';

const mockRunApprovalGate = vi.fn();

vi.mock('../approval-gate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof approvalGateModule>();
  return {
    ...actual,
    runApprovalGate: mockRunApprovalGate,
  };
});

let savedExitCode: number | string | undefined;

beforeEach(() => {
  savedExitCode = process.exitCode;
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = savedExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  mockRunApprovalGate.mockReset();
});

function captureSignalHandlers() {
  const handlers = new Map<string, () => void>();
  const originalOn = process.on.bind(process);
  const originalOff = process.off.bind(process);

  vi.spyOn(process, 'on').mockImplementation(((
    event: string | symbol,
    listener: (...args: unknown[]) => void,
  ) => {
    if (event === 'SIGINT' || event === 'SIGTERM') {
      handlers.set(event, listener);
      return process;
    }
    return originalOn(event, listener);
  }) as typeof process.on);

  const offSpy = vi.spyOn(process, 'off').mockImplementation(((
    event: string | symbol,
    listener: (...args: unknown[]) => void,
  ) => {
    if (event === 'SIGINT' || event === 'SIGTERM') {
      return process;
    }
    return originalOff(event, listener);
  }) as typeof process.off);

  return { handlers, offSpy };
}

describe('cli/approval-gate', () => {
  it('completes with exitCode 0 and cleans up signal listeners', async () => {
    const { handlers, offSpy } = captureSignalHandlers();
    mockRunApprovalGate.mockResolvedValueOnce({
      outcome: 'decision',
      output: { decision: 'allow' },
      stdoutText: '{"decision":"allow"}\n',
      request: null,
      fallbackMode: 'allow',
    });

    vi.resetModules();
    await import('./approval-gate.js');

    expect(mockRunApprovalGate).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(0);
    expect(handlers.has('SIGINT')).toBe(true);
    expect(handlers.has('SIGTERM')).toBe(true);
    expect(offSpy).toHaveBeenCalledWith('SIGINT', handlers.get('SIGINT'));
    expect(offSpy).toHaveBeenCalledWith('SIGTERM', handlers.get('SIGTERM'));
  });

  it('aborts and sets exitCode 130 on SIGINT without writing stdout', async () => {
    const { handlers, offSpy } = captureSignalHandlers();
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);

    let capturedSignal: AbortSignal | undefined;
    let resolveGate: (() => void) | undefined;
    mockRunApprovalGate.mockImplementationOnce(
      async (options?: { signal?: AbortSignal }) => {
        capturedSignal = options?.signal;
        await new Promise<void>((resolve) => {
          resolveGate = resolve;
        });
      },
    );

    vi.resetModules();
    const importPromise = import('./approval-gate.js');
    await vi.waitFor(() => {
      expect(handlers.has('SIGINT')).toBe(true);
      expect(resolveGate).toBeDefined();
    });

    const sigIntHandler = handlers.get('SIGINT');
    expect(sigIntHandler).toBeDefined();
    sigIntHandler?.();
    expect(capturedSignal?.aborted).toBe(true);

    resolveGate?.();
    await importPromise;

    expect(process.exitCode).toBe(130);
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(offSpy).toHaveBeenCalledWith('SIGINT', sigIntHandler);
  });

  it('aborts and sets exitCode 143 on SIGTERM without writing stdout', async () => {
    const { handlers, offSpy } = captureSignalHandlers();
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);

    let capturedSignal: AbortSignal | undefined;
    let resolveGate: (() => void) | undefined;
    mockRunApprovalGate.mockImplementationOnce(
      async (options?: { signal?: AbortSignal }) => {
        capturedSignal = options?.signal;
        await new Promise<void>((resolve) => {
          resolveGate = resolve;
        });
      },
    );

    vi.resetModules();
    const importPromise = import('./approval-gate.js');
    await vi.waitFor(() => {
      expect(handlers.has('SIGTERM')).toBe(true);
      expect(resolveGate).toBeDefined();
    });

    const sigTermHandler = handlers.get('SIGTERM');
    expect(sigTermHandler).toBeDefined();
    sigTermHandler?.();
    expect(capturedSignal?.aborted).toBe(true);

    resolveGate?.();
    await importPromise;

    expect(process.exitCode).toBe(143);
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(offSpy).toHaveBeenCalledWith('SIGTERM', sigTermHandler);
  });

  it('writes fallback on unexpected rejection according to fallback mode', async () => {
    captureSignalHandlers();
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);

    mockRunApprovalGate.mockRejectedValueOnce(new Error('boom-allow'));
    vi.resetModules();
    await import('./approval-gate.js');
    expect(stdoutSpy).toHaveBeenCalledWith('{"decision":"allow"}\n');
    expect(process.exitCode).toBe(0);

    stdoutSpy.mockClear();
    vi.stubEnv('AGY_DECK_APPROVAL_FALLBACK', 'deny');
    mockRunApprovalGate.mockRejectedValueOnce(new Error('boom-deny'));
    vi.resetModules();
    await import('./approval-gate.js');
    expect(stdoutSpy).toHaveBeenCalledWith(
      '{"decision":"deny","reason":"Unexpected approval gate error"}\n',
    );
    expect(process.exitCode).toBe(0);

    stdoutSpy.mockClear();
    vi.stubEnv('AGY_DECK_APPROVAL_FALLBACK', 'passthrough');
    mockRunApprovalGate.mockRejectedValueOnce(new Error('boom-pass'));
    vi.resetModules();
    await import('./approval-gate.js');
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);

    vi.stubEnv('AGY_DECK_APPROVAL_FALLBACK', 'allow');
    stdoutSpy.mockImplementation(() => {
      throw new Error('stdout broken');
    });
    mockRunApprovalGate.mockRejectedValueOnce(new Error('boom-stdout'));
    vi.resetModules();
    await import('./approval-gate.js');
    expect(process.exitCode).toBe(0);
  });

  it('skips fallback output when rejection happens after SIGINT abort', async () => {
    const { handlers } = captureSignalHandlers();
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);

    let rejectGate: ((reason?: unknown) => void) | undefined;
    mockRunApprovalGate.mockImplementationOnce(
      async () =>
        await new Promise<never>((_resolve, reject) => {
          rejectGate = reject;
        }),
    );

    vi.resetModules();
    const importPromise = import('./approval-gate.js');
    await vi.waitFor(() => {
      expect(handlers.has('SIGINT')).toBe(true);
      expect(rejectGate).toBeDefined();
    });

    handlers.get('SIGINT')?.();
    rejectGate?.(new Error('aborted rejection'));
    await importPromise;

    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(130);
  });
});
