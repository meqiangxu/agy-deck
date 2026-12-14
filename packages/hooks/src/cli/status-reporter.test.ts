import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as statusReporterModule from '../status-reporter.js';

const mockRunStatusReporter = vi.fn();

vi.mock('../status-reporter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof statusReporterModule>();
  return {
    ...actual,
    runStatusReporter: mockRunStatusReporter,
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
  mockRunStatusReporter.mockReset();
});

describe('cli/status-reporter', () => {
  it('runs status reporter and exits with code 0', async () => {
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    mockRunStatusReporter.mockResolvedValueOnce({
      statusLine: '[agy] ready',
      posted: true,
      parsed: {
        display: { label: 'ready' },
        ingestPayload: null,
      },
    });

    vi.resetModules();
    await import('./status-reporter.js');

    expect(mockRunStatusReporter).toHaveBeenCalledTimes(1);
    expect(mockRunStatusReporter).toHaveBeenCalledWith();
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it('swallows unexpected errors and still exits with code 0', async () => {
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    process.exitCode = 1;
    mockRunStatusReporter.mockRejectedValueOnce(new Error('boom'));

    vi.resetModules();
    await import('./status-reporter.js');

    expect(mockRunStatusReporter).toHaveBeenCalledTimes(1);
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });
});
