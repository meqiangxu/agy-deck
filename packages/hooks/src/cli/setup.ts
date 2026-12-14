import { buildHookConfigSnippets, formatSetupInstructions } from '../setup.js';

const USAGE = [
  'Usage: agy-deck-hooks-setup [--json] [--help]',
  '',
  'Prints Antigravity CLI configuration snippets for agy-deck hooks.',
  '',
  'Options:',
  '  --json       Output configuration paths and snippets as JSON',
  '  -h, --help   Show this help message',
].join('\n');

function runSetupCli(argv: string[]): void {
  let jsonMode = false;

  for (const arg of argv) {
    if (arg === '--json') {
      jsonMode = true;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${USAGE}\n`);
      return;
    } else {
      process.stderr.write(`Unknown option: ${arg}\n${USAGE}\n`);
      process.exitCode = 1;
      return;
    }
  }

  const snippets = buildHookConfigSnippets();
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(snippets, null, 2)}\n`);
    return;
  }

  process.stdout.write(`${formatSetupInstructions(snippets)}\n`);
}

runSetupCli(process.argv.slice(2));
