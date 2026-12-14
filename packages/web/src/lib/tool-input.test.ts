import { describe, expect, it } from 'vitest';
import {
  formatToolInput,
  formatToolInputSummary,
  safeFormatToolInputJson,
} from './tool-input.js';

describe('safeFormatToolInputJson', () => {
  it('formats plain objects and handles circular, BigInt, and undefined toJSON', () => {
    expect(safeFormatToolInputJson({ a: 1 })).toBe('{\n  "a": 1\n}');

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(safeFormatToolInputJson(circular)).toBe(
      '[Unserializable toolInput]',
    );

    expect(safeFormatToolInputJson({ count: BigInt(42) })).toBe(
      '[Unserializable toolInput]',
    );

    expect(
      safeFormatToolInputJson({
        toJSON: () => undefined,
      }),
    ).toBe('[Unserializable toolInput]');
  });
});

describe('formatToolInput', () => {
  it('extracts command keys without truncation and formats remaining fields', () => {
    const longCmd = `echo ${'x'.repeat(250)}`;
    expect(
      formatToolInput({
        command: longCmd,
        timeoutMs: 5000,
      }),
    ).toEqual({
      primaryCommand: longCmd,
      formattedJson: '{\n  "timeoutMs": 5000\n}',
    });

    expect(formatToolInput({ cmd: '  git status  ' })).toEqual({
      primaryCommand: '  git status  ',
    });

    expect(formatToolInput({ CommandLine: 'pnpm test' })).toEqual({
      primaryCommand: 'pnpm test',
    });

    expect(formatToolInput({ command_line: 'ls -la' })).toEqual({
      primaryCommand: 'ls -la',
    });
  });

  it('skips blank command keys and leaves non-command inputs as JSON', () => {
    expect(
      formatToolInput({
        command: '   ',
        cmd: 'git diff',
      }),
    ).toEqual({
      primaryCommand: 'git diff',
      formattedJson: '{\n  "command": "   "\n}',
    });

    expect(formatToolInput({ path: 'src/index.ts', line: 10 })).toEqual({
      formattedJson: '{\n  "path": "src/index.ts",\n  "line": 10\n}',
    });

    expect(formatToolInput({})).toEqual({
      formattedJson: '{}',
    });
  });

  it('handles unserializable remaining fields gracefully', () => {
    const circular: Record<string, unknown> = { command: 'echo ok' };
    circular.self = circular;
    expect(formatToolInput(circular)).toEqual({
      primaryCommand: 'echo ok',
      formattedJson: '[Unserializable toolInput]',
    });
  });
});

describe('formatToolInputSummary', () => {
  it('extracts all command and target keys and trims whitespace', () => {
    expect(formatToolInputSummary({ command: '  pnpm lint  ' })).toBe(
      'pnpm lint',
    );
    expect(formatToolInputSummary({ cmd: 'git status' })).toBe('git status');
    expect(formatToolInputSummary({ CommandLine: 'npm test' })).toBe(
      'npm test',
    );
    expect(formatToolInputSummary({ command_line: 'pwd' })).toBe('pwd');
    expect(formatToolInputSummary({ path: 'src/a.ts' })).toBe('src/a.ts');
    expect(formatToolInputSummary({ Path: 'src/b.ts' })).toBe('src/b.ts');
    expect(formatToolInputSummary({ TargetFile: 'src/c.ts' })).toBe('src/c.ts');
    expect(formatToolInputSummary({ file: 'src/d.ts' })).toBe('src/d.ts');
    expect(formatToolInputSummary({ url: 'https://example.com' })).toBe(
      'https://example.com',
    );
    expect(formatToolInputSummary({ query: 'vitest' })).toBe('vitest');
  });

  it('skips blank keys, formats fallback JSON, and never throws', () => {
    expect(
      formatToolInputSummary({ command: '   ', path: 'src/fallback.ts' }),
    ).toBe('src/fallback.ts');
    expect(formatToolInputSummary({})).toBe('{}');
    expect(formatToolInputSummary({ count: 3 })).toBe('{\n  "count": 3\n}');

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(formatToolInputSummary(circular)).toBe('[Unserializable toolInput]');
    expect(formatToolInputSummary({ big: BigInt(10) })).toBe(
      '[Unserializable toolInput]',
    );
  });
});
