export interface FormattedToolInput {
  primaryCommand?: string;
  formattedJson?: string;
}

const COMMAND_KEYS = ['command', 'cmd', 'CommandLine', 'command_line'] as const;

const SUMMARY_KEYS = [
  ...COMMAND_KEYS,
  'path',
  'Path',
  'TargetFile',
  'file',
  'url',
  'query',
] as const;

function findFirstNonEmptyString(
  toolInput: Record<string, unknown>,
  keys: readonly string[],
): { key: string; value: string } | undefined {
  for (const key of keys) {
    const candidate = toolInput[key];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return { key, value: candidate };
    }
  }
  return undefined;
}

/**
 * Safely serializes `toolInput` as indented JSON, returning a fallback string
 * if serialization throws or produces `undefined`.
 */
export function safeFormatToolInputJson(
  value: Record<string, unknown>,
): string {
  try {
    const serialized: unknown = JSON.stringify(value, null, 2);
    return typeof serialized === 'string'
      ? serialized
      : '[Unserializable toolInput]';
  } catch {
    return '[Unserializable toolInput]';
  }
}

/** Formats toolInput without truncation, extracting any shell command. */
export function formatToolInput(
  toolInput: Record<string, unknown>,
): FormattedToolInput {
  const match = findFirstNonEmptyString(toolInput, COMMAND_KEYS);
  const commandKey = match?.key;
  const primaryCommand = match?.value;

  const remaining: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(toolInput)) {
    if (key !== commandKey) {
      remaining[key] = value;
    }
  }

  let formattedJson: string | undefined;
  if (Object.keys(remaining).length > 0) {
    formattedJson = safeFormatToolInputJson(remaining);
  }

  if (primaryCommand === undefined && formattedJson === undefined) {
    formattedJson = '{}';
  }

  return {
    ...(primaryCommand !== undefined ? { primaryCommand } : {}),
    ...(formattedJson !== undefined ? { formattedJson } : {}),
  };
}

/** Formats an approval's `toolInput` into a concise human-readable summary. */
export function formatToolInputSummary(
  toolInput: Record<string, unknown>,
): string {
  const match = findFirstNonEmptyString(toolInput, SUMMARY_KEYS);
  if (match !== undefined) {
    return match.value.trim();
  }
  if (Object.keys(toolInput).length === 0) {
    return '{}';
  }
  return safeFormatToolInputJson(toolInput);
}
