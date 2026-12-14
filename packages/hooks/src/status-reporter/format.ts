import { clampPct } from './parse.js';
import { type StatusDisplayInfo } from './types.js';

export const MAX_PROJECT_LENGTH = 32;
export const MAX_BRANCH_LENGTH = 32;
export const MAX_ACTION_LENGTH = 48;

/** Strips ANSI CSI/OSC sequences and control characters into a single line. */
export function sanitizeSingleLine(value: string): string {
  // Strip ANSI CSI/OSC sequences and ASCII control characters.
  const withoutAnsi = value
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');
  // eslint-disable-next-line no-control-regex
  const withoutControls = withoutAnsi.replace(/[\u0000-\u001f\u007f]/g, ' ');
  return withoutControls.replace(/\s+/g, ' ').trim();
}

/** Truncates a display field with `...` when it exceeds `maxLength`. */
export function truncateField(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength <= 3) {
    return value.slice(0, maxLength);
  }
  return `${value.slice(0, maxLength - 3)}...`;
}

/**
 * Formats a sanitized single-line status summary for terminal statusLine
 * output.
 */
export function formatStatusLine(display: StatusDisplayInfo): string {
  const project = truncateField(
    sanitizeSingleLine(display.projectName) || 'agy-deck',
    MAX_PROJECT_LENGTH,
  );
  const cleanBranch = display.branch
    ? truncateField(sanitizeSingleLine(display.branch), MAX_BRANCH_LENGTH)
    : '';
  const header =
    cleanBranch.length > 0 ? `${project} (${cleanBranch})` : project;

  const parts: string[] = [header];
  if (display.status !== undefined) {
    parts.push(display.status);
  }
  if (
    display.contextUsagePct !== undefined &&
    Number.isFinite(display.contextUsagePct)
  ) {
    const pct = Math.round(clampPct(display.contextUsagePct));
    parts.push(`ctx ${String(pct)}%`);
  }
  if (display.currentAction !== undefined) {
    const cleanAction = truncateField(
      sanitizeSingleLine(display.currentAction),
      MAX_ACTION_LENGTH,
    );
    if (cleanAction.length > 0) {
      parts.push(cleanAction);
    }
  }

  return parts.join(' | ');
}
