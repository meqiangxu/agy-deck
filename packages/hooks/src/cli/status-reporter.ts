import { runStatusReporter } from '../status-reporter.js';

try {
  await runStatusReporter();
} catch {
  // Never block Antigravity CLI or emit stderr on unexpected errors.
}

process.exitCode = 0;
