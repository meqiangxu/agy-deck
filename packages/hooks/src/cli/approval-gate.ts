import {
  buildFallbackDecision,
  resolveApprovalFallbackMode,
  runApprovalGate,
  serializeHookDecisionOutput,
} from '../approval-gate.js';

const controller = new AbortController();
let exitCode = 0;

const onSigInt = (): void => {
  exitCode = 130;
  controller.abort();
};

const onSigTerm = (): void => {
  exitCode = 143;
  controller.abort();
};

process.on('SIGINT', onSigInt);
process.on('SIGTERM', onSigTerm);

try {
  await runApprovalGate({ signal: controller.signal });
} catch {
  if (!controller.signal.aborted) {
    const fallback = buildFallbackDecision(
      resolveApprovalFallbackMode(),
      'Unexpected approval gate error',
    );
    if (fallback !== null) {
      try {
        process.stdout.write(`${serializeHookDecisionOutput(fallback)}\n`);
      } catch {
        // Never block Antigravity CLI or emit stderr on unexpected errors.
      }
    }
  }
} finally {
  process.off('SIGINT', onSigInt);
  process.off('SIGTERM', onSigTerm);
}

process.exitCode = exitCode;
