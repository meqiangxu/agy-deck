import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as setupModule from '../setup.js';
import { type HookSetupSnippets, formatSetupInstructions } from '../setup.js';

const mockFixture: HookSetupSnippets = {
  settingsPath: '/workspace/home/.gemini/antigravity-cli/settings.json',
  hooksPath: '/workspace/home/.gemini/antigravity-cli/hooks.json',
  binPaths: {
    packageRoot: '/workspace/agy-deck/packages/hooks',
    statusReporterPath:
      '/workspace/agy-deck/packages/hooks/dist/bin/status-reporter.js',
    approvalGatePath:
      '/workspace/agy-deck/packages/hooks/dist/bin/approval-gate.js',
  },
  settingsSnippet: {
    statusLine: {
      type: 'command',
      command:
        'node /workspace/agy-deck/packages/hooks/dist/bin/status-reporter.js',
    },
  },
  hooksSnippet: {
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command:
                'node /workspace/agy-deck/packages/hooks/dist/bin/approval-gate.js',
            },
          ],
        },
      ],
    },
  },
};

const mockBuildHookConfigSnippets = vi.hoisted(() => vi.fn());

vi.mock('../setup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof setupModule>();
  return {
    ...actual,
    buildHookConfigSnippets: mockBuildHookConfigSnippets,
  };
});

let savedArgv: string[];
let savedExitCode: number | string | undefined;

beforeEach(() => {
  savedArgv = [...process.argv];
  savedExitCode = process.exitCode;
  process.argv = ['node', 'setup.js'];
  process.exitCode = undefined;
  mockBuildHookConfigSnippets.mockReturnValue(mockFixture);
});

afterEach(() => {
  process.argv = savedArgv;
  process.exitCode = savedExitCode;
  vi.restoreAllMocks();
  mockBuildHookConfigSnippets.mockReset();
  mockBuildHookConfigSnippets.mockReturnValue(mockFixture);
});

describe('cli/setup', () => {
  it('prints formatted instructions in default mode', async () => {
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    vi.resetModules();
    await import('./setup.js');

    expect(mockBuildHookConfigSnippets).toHaveBeenCalledTimes(1);
    expect(stdoutSpy).toHaveBeenCalledWith(
      `${formatSetupInstructions(mockFixture)}\n`,
    );
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it('prints JSON snippets when --json is passed', async () => {
    process.argv = ['node', 'setup.js', '--json'];
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    vi.resetModules();
    await import('./setup.js');

    expect(mockBuildHookConfigSnippets).toHaveBeenCalledTimes(1);
    expect(stdoutSpy).toHaveBeenCalledWith(
      `${JSON.stringify(mockFixture, null, 2)}\n`,
    );
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it('prints usage when --help or -h is passed', async () => {
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    for (const flag of ['--help', '-h']) {
      stdoutSpy.mockClear();
      stderrSpy.mockClear();
      process.argv = ['node', 'setup.js', flag];

      vi.resetModules();
      await import('./setup.js');

      expect(mockBuildHookConfigSnippets).not.toHaveBeenCalled();
      expect(stdoutSpy).toHaveBeenCalledTimes(1);
      expect(stdoutSpy.mock.calls[0]?.[0]).toContain(
        'Usage: agy-deck-hooks-setup [--json] [--help]',
      );
      expect(stderrSpy).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    }
  });

  it('prints error and sets exitCode 1 for unknown options', async () => {
    process.argv = ['node', 'setup.js', '--unknown'];
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    vi.resetModules();
    await import('./setup.js');

    expect(mockBuildHookConfigSnippets).not.toHaveBeenCalled();
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledTimes(1);
    const stderrText = String(stderrSpy.mock.calls[0]?.[0] ?? '');
    expect(stderrText).toContain('Unknown option: --unknown');
    expect(stderrText).toContain(
      'Usage: agy-deck-hooks-setup [--json] [--help]',
    );
    expect(process.exitCode).toBe(1);
  });

  it('handles combined --json with --help or unknown options', async () => {
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    process.argv = ['node', 'setup.js', '--json', '--help'];
    vi.resetModules();
    await import('./setup.js');

    expect(mockBuildHookConfigSnippets).not.toHaveBeenCalled();
    expect(stdoutSpy.mock.calls[0]?.[0]).toContain(
      'Usage: agy-deck-hooks-setup [--json] [--help]',
    );
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();

    stdoutSpy.mockClear();
    stderrSpy.mockClear();
    process.argv = ['node', 'setup.js', '--json', '--bad'];
    vi.resetModules();
    await import('./setup.js');

    expect(mockBuildHookConfigSnippets).not.toHaveBeenCalled();
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(String(stderrSpy.mock.calls[0]?.[0] ?? '')).toContain(
      'Unknown option: --bad',
    );
    expect(process.exitCode).toBe(1);
  });
});
