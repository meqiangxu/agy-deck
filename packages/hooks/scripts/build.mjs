import { chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(scriptDir, '..');

function parseOutDir(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--out-dir') {
      const next = argv[index + 1];
      if (!next) {
        throw new Error('Missing value for --out-dir');
      }
      return path.resolve(next);
    }
    if (arg?.startsWith('--out-dir=')) {
      const value = arg.slice('--out-dir='.length);
      if (!value) {
        throw new Error('Missing value for --out-dir');
      }
      return path.resolve(value);
    }
  }
  return path.join(packageRoot, 'dist', 'bin');
}

const outDir = parseOutDir(process.argv.slice(2));
await mkdir(outDir, { recursive: true });

const entryPoints = {
  'status-reporter': path.join(packageRoot, 'src', 'cli', 'status-reporter.ts'),
  'lifecycle-reporter': path.join(
    packageRoot,
    'src',
    'cli',
    'lifecycle-reporter.ts',
  ),
  'approval-gate': path.join(packageRoot, 'src', 'cli', 'approval-gate.ts'),
  setup: path.join(packageRoot, 'src', 'cli', 'setup.ts'),
};

await build({
  entryPoints,
  outdir: outDir,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  minify: true,
  treeShaking: true,
  conditions: ['@agy-deck/source'],
  banner: {
    js: '#!/usr/bin/env node',
  },
});

const executableFiles = Object.keys(entryPoints).map((name) =>
  path.join(outDir, `${name}.js`),
);

await Promise.all(executableFiles.map((file) => chmod(file, 0o755)));
