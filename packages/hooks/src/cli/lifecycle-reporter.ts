import { runLifecycleReporter } from '../lifecycle-reporter.js';

try {
  await runLifecycleReporter();
} catch {
  const ignoreError = (): void => {
    // Never block Antigravity CLI or emit stderr on unexpected errors.
  };
  process.stdout.once('error', ignoreError);
  try {
    process.stdout.write('{}\n');
  } catch {
    // Ignore synchronous write errors.
  } finally {
    setImmediate(() => {
      process.stdout.off('error', ignoreError);
    });
  }
}

process.exitCode = 0;
