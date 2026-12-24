import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from '@agy-deck/shared';
import {
  DEFAULT_AGY_BIN,
  DEFAULT_AGY_COMMAND_TIMEOUT_MS,
  DEFAULT_GIT_DIFF_CONCURRENCY,
  DEFAULT_GIT_DIFF_TIMEOUT_MS,
  DEFAULT_GIT_PROBE_TIMEOUT_MS,
  DEFAULT_LIFECYCLE_IDLE_TIMEOUT_MS,
  getDefaultDaemonConfig,
  isLoopbackOrigin,
  resolveAgyBin,
  resolveDaemonConfig,
} from './index.js';

describe('getDefaultDaemonConfig', () => {
  it('returns the default daemon host, port, and base URL', () => {
    expect(getDefaultDaemonConfig()).toEqual({
      host: '127.0.0.1',
      port: 4099,
      baseUrl: 'http://127.0.0.1:4099',
    });
  });

  it('exports DEFAULT_GIT_PROBE_TIMEOUT_MS matching resolved config', () => {
    expect(DEFAULT_GIT_PROBE_TIMEOUT_MS).toBe(3_000);
    expect(resolveDaemonConfig({}, {}).gitProbeTimeoutMs).toBe(
      DEFAULT_GIT_PROBE_TIMEOUT_MS,
    );
  });
});

describe('resolveDaemonConfig', () => {
  it('supports environment overrides and ephemeral port 0', () => {
    const config = resolveDaemonConfig(
      {},
      {
        AGY_DECK_HOST: 'localhost',
        AGY_DECK_PORT: '0',
        AGY_DECK_DB_PATH: '/tmp/agy-test/daemon.db',
        AGY_DECK_PROJECTS_CACHE_PATH: '/tmp/agy-test/projects.json',
        AGY_DECK_HEARTBEAT_IDLE_TIMEOUT_MS: '20000',
        AGY_DECK_LIFECYCLE_IDLE_TIMEOUT_MS: '180000',
        AGY_DECK_WATCHDOG_INTERVAL_MS: '500',
        AGY_DECK_GIT_PROBE_INTERVAL_MS: '2500',
        AGY_DECK_GIT_PROBE_TIMEOUT_MS: '1500',
        AGY_DECK_GIT_PROBE_DEBOUNCE_MS: '0',
        AGY_DECK_GIT_PROBE_CONCURRENCY: '2',
        AGY_DECK_GIT_DIFF_CONCURRENCY: '3',
        AGY_DECK_GIT_DIFF_TIMEOUT_MS: '4500',
        AGY_DECK_AGY_BIN: '/opt/bin/agy',
        AGY_DECK_AGY_COMMAND_TIMEOUT_MS: '90000',
        AGY_DECK_APPROVAL_TIMEOUT_MS: '180000',
      },
    );

    expect(config).toEqual({
      host: 'localhost',
      port: 0,
      dbPath: '/tmp/agy-test/daemon.db',
      projectsCachePath: '/tmp/agy-test/projects.json',
      heartbeatIdleTimeoutMs: 20_000,
      lifecycleIdleTimeoutMs: 180_000,
      watchdogIntervalMs: 500,
      gitProbeIntervalMs: 2_500,
      gitProbeTimeoutMs: 1_500,
      gitProbeDebounceMs: 0,
      gitProbeConcurrency: 2,
      gitDiffConcurrency: 3,
      gitDiffTimeoutMs: 4_500,
      agyBin: '/opt/bin/agy',
      agyCommandTimeoutMs: 90_000,
      approvalTimeoutMs: 180_000,
    });
  });

  it('defaults and validates lifecycleIdleTimeoutMs', () => {
    expect(DEFAULT_LIFECYCLE_IDLE_TIMEOUT_MS).toBe(120_000);
    expect(resolveDaemonConfig({}, {}).lifecycleIdleTimeoutMs).toBe(
      DEFAULT_LIFECYCLE_IDLE_TIMEOUT_MS,
    );
    expect(
      resolveDaemonConfig({}, { AGY_DECK_LIFECYCLE_IDLE_TIMEOUT_MS: '90000' })
        .lifecycleIdleTimeoutMs,
    ).toBe(90_000);
    expect(
      resolveDaemonConfig(
        { lifecycleIdleTimeoutMs: 60_000 },
        { AGY_DECK_LIFECYCLE_IDLE_TIMEOUT_MS: '90000' },
      ).lifecycleIdleTimeoutMs,
    ).toBe(60_000);

    expect(() => resolveDaemonConfig({ lifecycleIdleTimeoutMs: 0 })).toThrow(
      RangeError,
    );
    expect(() => resolveDaemonConfig({ lifecycleIdleTimeoutMs: -1 })).toThrow(
      RangeError,
    );
    expect(() => resolveDaemonConfig({ lifecycleIdleTimeoutMs: 1.5 })).toThrow(
      RangeError,
    );
    expect(() =>
      resolveDaemonConfig({}, { AGY_DECK_LIFECYCLE_IDLE_TIMEOUT_MS: 'abc' }),
    ).toThrow(RangeError);
  });

  it('defaults and validates gitDiffConcurrency, gitDiffTimeoutMs, agyBin, and agyCommandTimeoutMs', () => {
    const defaults = resolveDaemonConfig({}, {});
    expect(defaults.gitDiffConcurrency).toBe(DEFAULT_GIT_DIFF_CONCURRENCY);
    expect(defaults.gitDiffTimeoutMs).toBe(DEFAULT_GIT_DIFF_TIMEOUT_MS);
    expect(defaults.agyBin).toBe(DEFAULT_AGY_BIN);
    expect(defaults.agyCommandTimeoutMs).toBe(DEFAULT_AGY_COMMAND_TIMEOUT_MS);

    expect(() => resolveDaemonConfig({ gitDiffConcurrency: 0 })).toThrow(
      RangeError,
    );
    expect(() =>
      resolveDaemonConfig({}, { AGY_DECK_GIT_DIFF_CONCURRENCY: '0' }),
    ).toThrow(RangeError);
    expect(() => resolveDaemonConfig({ gitDiffTimeoutMs: 0 })).toThrow(
      RangeError,
    );
    expect(() => resolveDaemonConfig({ agyBin: '   ' })).toThrow(RangeError);
    expect(() => resolveDaemonConfig({ agyBin: '/bin/agy\0' })).toThrow(
      RangeError,
    );
    expect(() => resolveDaemonConfig({ agyCommandTimeoutMs: 0 })).toThrow(
      RangeError,
    );
  });

  it('resolves agyBin precedence: options > AGY_DECK_AGY_BIN > AGY_BIN > default', () => {
    expect(resolveAgyBin(undefined, {})).toBe(DEFAULT_AGY_BIN);
    expect(resolveAgyBin(undefined, { AGY_BIN: '/opt/agy' })).toBe('/opt/agy');
    expect(
      resolveAgyBin(undefined, {
        AGY_DECK_AGY_BIN: '   ',
        AGY_BIN: '/opt/agy',
      }),
    ).toBe('/opt/agy');
    expect(
      resolveAgyBin(undefined, {
        AGY_DECK_AGY_BIN: '/deck/agy',
        AGY_BIN: '/opt/agy',
      }),
    ).toBe('/deck/agy');
    expect(
      resolveAgyBin('/explicit/agy', {
        AGY_DECK_AGY_BIN: '/deck/agy',
        AGY_BIN: '/opt/agy',
      }),
    ).toBe('/explicit/agy');
  });

  it('defaults approvalTimeoutMs and lets options override env', () => {
    expect(resolveDaemonConfig({}, {}).approvalTimeoutMs).toBe(
      DEFAULT_APPROVAL_TIMEOUT_MS,
    );
    expect(
      resolveDaemonConfig(
        { approvalTimeoutMs: 120_000 },
        { AGY_DECK_APPROVAL_TIMEOUT_MS: '240000' },
      ).approvalTimeoutMs,
    ).toBe(120_000);
    expect(
      resolveDaemonConfig({ approvalTimeoutMs: 1 }, {}).approvalTimeoutMs,
    ).toBe(1);
    expect(
      resolveDaemonConfig(
        { approvalTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS },
        {},
      ).approvalTimeoutMs,
    ).toBe(DEFAULT_APPROVAL_TIMEOUT_MS);
    expect(
      resolveDaemonConfig({}, { AGY_DECK_APPROVAL_TIMEOUT_MS: '1' })
        .approvalTimeoutMs,
    ).toBe(1);
    expect(
      resolveDaemonConfig(
        {},
        { AGY_DECK_APPROVAL_TIMEOUT_MS: String(DEFAULT_APPROVAL_TIMEOUT_MS) },
      ).approvalTimeoutMs,
    ).toBe(DEFAULT_APPROVAL_TIMEOUT_MS);
  });

  it('rejects non-loopback hosts', () => {
    expect(() => resolveDaemonConfig({ host: '0.0.0.0' })).toThrow(RangeError);
    expect(() => resolveDaemonConfig({ host: '192.168.1.50' })).toThrow(
      RangeError,
    );
  });

  it('rejects invalid ports and intervals', () => {
    expect(() => resolveDaemonConfig({ port: -1 })).toThrow(RangeError);
    expect(() => resolveDaemonConfig({ port: 70_000 })).toThrow(RangeError);
    expect(() =>
      resolveDaemonConfig({}, { AGY_DECK_PORT: 'not-a-number' }),
    ).toThrow(RangeError);
    expect(() => resolveDaemonConfig({ heartbeatIdleTimeoutMs: 0 })).toThrow(
      RangeError,
    );
    expect(() => resolveDaemonConfig({ watchdogIntervalMs: -5 })).toThrow(
      RangeError,
    );
    expect(() => resolveDaemonConfig({ gitProbeIntervalMs: 0 })).toThrow(
      RangeError,
    );
    expect(() => resolveDaemonConfig({ gitProbeTimeoutMs: 0 })).toThrow(
      RangeError,
    );
    expect(() => resolveDaemonConfig({ gitProbeDebounceMs: -1 })).toThrow(
      RangeError,
    );
    expect(() => resolveDaemonConfig({ gitProbeConcurrency: 0 })).toThrow(
      RangeError,
    );
    expect(() => resolveDaemonConfig({ approvalTimeoutMs: 0 })).toThrow(
      RangeError,
    );
    expect(() => resolveDaemonConfig({ approvalTimeoutMs: -1 })).toThrow(
      RangeError,
    );
    expect(() => resolveDaemonConfig({ approvalTimeoutMs: 1.5 })).toThrow(
      RangeError,
    );
    expect(() =>
      resolveDaemonConfig({}, { AGY_DECK_APPROVAL_TIMEOUT_MS: '0' }),
    ).toThrow(RangeError);
    expect(() =>
      resolveDaemonConfig({}, { AGY_DECK_APPROVAL_TIMEOUT_MS: '-10' }),
    ).toThrow(RangeError);
    expect(() =>
      resolveDaemonConfig({}, { AGY_DECK_APPROVAL_TIMEOUT_MS: 'not-a-number' }),
    ).toThrow(RangeError);
    expect(() =>
      resolveDaemonConfig({
        approvalTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS + 1,
      }),
    ).toThrow(RangeError);
    expect(() =>
      resolveDaemonConfig({ approvalTimeoutMs: 2_147_483_648 }),
    ).toThrow(RangeError);
    expect(() =>
      resolveDaemonConfig(
        {},
        {
          AGY_DECK_APPROVAL_TIMEOUT_MS: String(DEFAULT_APPROVAL_TIMEOUT_MS + 1),
        },
      ),
    ).toThrow(RangeError);
    expect(() =>
      resolveDaemonConfig({}, { AGY_DECK_APPROVAL_TIMEOUT_MS: '2147483648' }),
    ).toThrow(RangeError);
  });
});

describe('isLoopbackOrigin', () => {
  it('accepts strict loopback HTTP origins and rejects others', () => {
    expect(isLoopbackOrigin('http://localhost:3000')).toBe(true);
    expect(isLoopbackOrigin('http://127.0.0.1:4099')).toBe(true);
    expect(isLoopbackOrigin('http://[::1]:5173')).toBe(true);
    expect(isLoopbackOrigin('https://evil.com')).toBe(false);
    expect(isLoopbackOrigin('http://localhost.evil.com')).toBe(false);
    expect(isLoopbackOrigin('https://localhost:3000')).toBe(false);
    expect(isLoopbackOrigin('not-a-url')).toBe(false);
  });
});

describe('daemon stdout purity', () => {
  it('avoids console.log/info/debug/dir/table/trace and process.stdout in non-CLI modules', () => {
    const srcDir = path.dirname(fileURLToPath(import.meta.url));
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    const forbidden =
      /\bconsole\.(log|info|debug|dir|table|trace)\b|\bprocess\.stdout\b/;
    const violations: string[] = [];

    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      if (
        !entry.name.endsWith('.ts') ||
        entry.name.endsWith('.test.ts') ||
        entry.name === 'cli.ts'
      ) {
        continue;
      }
      const content = fs.readFileSync(path.join(srcDir, entry.name), 'utf8');
      if (forbidden.test(content)) {
        violations.push(entry.name);
      }
    }

    expect(violations).toEqual([]);
  });
});
