import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as lifecycleReporterModule from '../lifecycle-reporter.js';

const mockRunLifecycleReporter = vi.fn();

vi.mock('../lifecycle-reporter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof lifecycleReporterModule>();
  return {
    ...actual,
    runLifecycleReporter: mockRunLifecycleReporter,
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
  mockRunLifecycleReporter.mockReset();
});

describe('cli/lifecycle-reporter', () => {
  it('runs lifecycle reporter and exits with code 0', async () => {
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    mockRunLifecycleReporter.mockResolvedValueOnce({
      stdoutText: '{}\n',
      posted: true,
      parsed: {
        protojsonOutput: '{}',
        ingestPayload: null,
      },
    });

    vi.resetModules();
    await import('./lifecycle-reporter.js');

    expect(mockRunLifecycleReporter).toHaveBeenCalledTimes(1);
    expect(mockRunLifecycleReporter).toHaveBeenCalledWith();
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it('writes {} and exits with code 0 on unexpected errors', async () => {
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    process.exitCode = 1;
    mockRunLifecycleReporter.mockRejectedValueOnce(new Error('boom'));

    vi.resetModules();
    await import('./lifecycle-reporter.js');

    expect(mockRunLifecycleReporter).toHaveBeenCalledTimes(1);
    expect(stdoutSpy).toHaveBeenCalledWith('{}\n');
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });
});
