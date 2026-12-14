import { promises as fs } from 'node:fs';
import path from 'node:path';

export type DirectoryValidationFailureKind =
  'empty_or_invalid' | 'not_absolute' | 'not_found' | 'not_directory';

export interface ValidateDirectoryOptions {
  label?: string;
  requireAbsolute?: boolean;
}

/** Error thrown when a directory path fails validation or stat checks. */
export class DirectoryValidationError extends Error {
  readonly kind: DirectoryValidationFailureKind;

  constructor(kind: DirectoryValidationFailureKind, message: string) {
    super(message);
    this.name = 'DirectoryValidationError';
    this.kind = kind;
  }
}

/**
 * Validates that a directory path is non-empty, free of NUL bytes, optionally
 * absolute, and resolves to an existing directory on disk.
 */
export async function validateDirectory(
  dirPath: string,
  options: ValidateDirectoryOptions = {},
): Promise<string> {
  const label = options.label ?? 'Directory';
  const trimmed = dirPath.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    throw new DirectoryValidationError(
      'empty_or_invalid',
      `${label} is invalid: "${dirPath}"`,
    );
  }

  if (options.requireAbsolute === true && !path.isAbsolute(trimmed)) {
    throw new DirectoryValidationError(
      'not_absolute',
      `${label} must be an absolute path: "${dirPath}"`,
    );
  }

  const resolved = path.resolve(trimmed);
  let stats: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stats = await fs.stat(resolved);
  } catch {
    throw new DirectoryValidationError(
      'not_found',
      `${label} does not exist: "${resolved}"`,
    );
  }

  if (!stats.isDirectory()) {
    throw new DirectoryValidationError(
      'not_directory',
      `${label} is not a directory: "${resolved}"`,
    );
  }

  return resolved;
}
