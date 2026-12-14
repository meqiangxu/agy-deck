import { execFile } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildHookConfigSnippets,
  formatSetupInstructions,
  resolveHookBinPaths,
  type HookSetupSnippets,
} from './setup.js';

const execFileAsync = promisify(execFile);
const hooksPackageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const buildScriptPath = path.join(hooksPackageRoot, 'scripts', 'build.mjs');

describe('resolveHookBinPaths & buildHookConfigSnippets', () => {
  it('resolves dynamic executable paths under @agy-deck/hooks', () => {
    const binPaths = resolveHookBinPaths();
    expect(binPaths.packageRoot).toBe(hooksPackageRoot);
    expect(binPaths.statusReporterPath).toBe(
      path.join(hooksPackageRoot, 'dist', 'bin', 'status-reporter.js'),
    );
    expect(binPaths.approvalGatePath).toBe(
      path.join(hooksPackageRoot, 'dist', 'bin', 'approval-gate.js'),
    );
  });

  it('builds valid settings.json and hooks.json snippets for custom homeDir', () => {
    const customHome = path.join(os.tmpdir(), 'custom-agy-home');
    const snippets = buildHookConfigSnippets({
      homeDir: customHome,
      packageRoot: hooksPackageRoot,
    });

    expect(snippets.settingsPath).toBe(
      path.join(customHome, '.gemini', 'antigravity-cli', 'settings.json'),
    );
    expect(snippets.hooksPath).toBe(
      path.join(customHome, '.gemini', 'antigravity-cli', 'hooks.json'),
    );
    expect(snippets.settingsSnippet).toEqual({
      statusLine: {
        type: 'command',
        command: path.join(
          hooksPackageRoot,
          'dist',
          'bin',
          'status-reporter.js',
        ),
      },
    });
    expect(snippets.hooksSnippet).toEqual({
      hooks: {
        PreToolUse: [
          {
            matcher: '*',
            hooks: [
              {
                type: 'command',
                command: path.join(
                  hooksPackageRoot,
                  'dist',
                  'bin',
                  'approval-gate.js',
                ),
              },
            ],
          },
        ],
      },
    });
  });

  it('formats human-readable instructions containing parseable JSON', () => {
    const snippets = buildHookConfigSnippets({
      homeDir: path.join(os.tmpdir(), 'test-home'),
    });
    const output = formatSetupInstructions(snippets);

    expect(output).toContain(snippets.settingsPath);
    expect(output).toContain(snippets.hooksPath);
    expect(output).toContain('"statusLine"');
    expect(output).toContain('"PreToolUse"');
    expect(output).toContain('approval-gate.js');
    expect(output).not.toContain('will be implemented separately');
  });
});

describe('bundled setup CLI', () => {
  let tempDir = '';
  let setupBinPath = '';

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'agy-hooks-setup-e2e-'));
    await execFileAsync(process.execPath, [
      buildScriptPath,
      '--out-dir',
      tempDir,
    ]);
    setupBinPath = path.join(tempDir, 'setup.js');
    await access(path.join(tempDir, 'approval-gate.js'), constants.X_OK);
  });

  afterAll(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('supports --json, default output, --help, and rejects unknown flags', async () => {
    const jsonRun = await execFileAsync(process.execPath, [
      setupBinPath,
      '--json',
    ]);
    expect(jsonRun.stderr).toBe('');
    const parsed = JSON.parse(jsonRun.stdout) as HookSetupSnippets;
    expect(parsed.settingsSnippet.statusLine.type).toBe('command');
    expect(parsed.hooksSnippet.hooks.PreToolUse[0]?.matcher).toBe('*');

    const defaultRun = await execFileAsync(process.execPath, [setupBinPath]);
    expect(defaultRun.stderr).toBe('');
    expect(defaultRun.stdout).toContain('agy-deck Antigravity CLI Hook Setup');

    const helpRun = await execFileAsync(process.execPath, [
      setupBinPath,
      '--help',
    ]);
    expect(helpRun.stdout).toContain('Usage: agy-deck-hooks-setup');

    await expect(
      execFileAsync(process.execPath, [setupBinPath, '--bogus']),
    ).rejects.toThrow();
  });
});
