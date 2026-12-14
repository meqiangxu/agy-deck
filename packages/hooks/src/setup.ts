import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOKS_PACKAGE_NAME = '@agy-deck/hooks';

/** Resolved filesystem paths to the bundled hook executables. */
export interface HookBinPaths {
  packageRoot: string;
  statusReporterPath: string;
  approvalGatePath: string;
}

/** Options for building Antigravity CLI hook configuration snippets. */
export interface HookSetupOptions {
  packageRoot?: string;
  homeDir?: string;
}

/** Antigravity CLI `settings.json` statusLine configuration snippet. */
export interface SettingsStatusLineSnippet {
  statusLine: {
    type: 'command';
    command: string;
  };
}

/** Antigravity CLI `hooks.json` PreToolUse hook configuration snippet. */
export interface HooksPreToolUseSnippet {
  hooks: {
    PreToolUse: Array<{
      matcher: string;
      hooks: Array<{
        type: 'command';
        command: string;
      }>;
    }>;
  };
}

/** Complete Antigravity CLI hook paths and JSON configuration snippets. */
export interface HookSetupSnippets {
  settingsPath: string;
  hooksPath: string;
  binPaths: HookBinPaths;
  settingsSnippet: SettingsStatusLineSnippet;
  hooksSnippet: HooksPreToolUseSnippet;
}

function findHooksPackageRoot(startDir: string): string | undefined {
  let current = path.resolve(startDir);

  for (let depth = 0; depth < 64; depth += 1) {
    const pkgPath = path.join(current, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          name?: unknown;
        };
        if (parsed.name === HOOKS_PACKAGE_NAME) {
          return current;
        }
      } catch {
        // Ignore unreadable or invalid package.json and continue walking up.
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

/**
 * Resolves the local executable paths for `status-reporter.js` and
 * `approval-gate.js` relative to `@agy-deck/hooks`.
 */
export function resolveHookBinPaths(packageRoot?: string): HookBinPaths {
  if (packageRoot !== undefined) {
    const resolvedRoot = path.resolve(packageRoot);
    const binDir = path.join(resolvedRoot, 'dist', 'bin');
    return {
      packageRoot: resolvedRoot,
      statusReporterPath: path.join(binDir, 'status-reporter.js'),
      approvalGatePath: path.join(binDir, 'approval-gate.js'),
    };
  }

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const discoveredRoot = findHooksPackageRoot(currentDir);
  if (discoveredRoot !== undefined) {
    const binDir = path.join(discoveredRoot, 'dist', 'bin');
    return {
      packageRoot: discoveredRoot,
      statusReporterPath: path.join(binDir, 'status-reporter.js'),
      approvalGatePath: path.join(binDir, 'approval-gate.js'),
    };
  }

  return {
    packageRoot: path.resolve(currentDir, '..', '..'),
    statusReporterPath: path.join(currentDir, 'status-reporter.js'),
    approvalGatePath: path.join(currentDir, 'approval-gate.js'),
  };
}

/**
 * Builds target Antigravity CLI config file paths and valid JSON snippets for
 * `settings.json` (`statusLine`) and `hooks.json` (`PreToolUse`).
 */
export function buildHookConfigSnippets(
  options?: HookSetupOptions,
): HookSetupSnippets {
  const homeDir = path.resolve(options?.homeDir ?? os.homedir());
  const configDir = path.join(homeDir, '.gemini', 'antigravity-cli');
  const binPaths = resolveHookBinPaths(options?.packageRoot);

  return {
    settingsPath: path.join(configDir, 'settings.json'),
    hooksPath: path.join(configDir, 'hooks.json'),
    binPaths,
    settingsSnippet: {
      statusLine: {
        type: 'command',
        command: binPaths.statusReporterPath,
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
                command: binPaths.approvalGatePath,
              },
            ],
          },
        ],
      },
    },
  };
}

/**
 * Formats human-readable setup instructions containing copy-pasteable JSON
 * snippets for Antigravity CLI.
 */
export function formatSetupInstructions(snippets: HookSetupSnippets): string {
  const settingsJson = JSON.stringify(snippets.settingsSnippet, null, 2);
  const hooksJson = JSON.stringify(snippets.hooksSnippet, null, 2);

  return [
    'agy-deck Antigravity CLI Hook Setup',
    '====================================',
    '',
    `1. Add or merge into ${snippets.settingsPath}:`,
    '',
    settingsJson,
    '',
    `2. Add or merge into ${snippets.hooksPath}:`,
    '',
    hooksJson,
    '',
    'Both statusLine (status-reporter.js) and PreToolUse (approval-gate.js) hooks are ready.',
    'Optional env vars: AGY_DECK_DAEMON_URL (override daemon URL), AGY_DECK_APPROVAL_FALLBACK (allow|deny|passthrough).',
  ].join('\n');
}
