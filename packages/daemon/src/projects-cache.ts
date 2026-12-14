import fs from 'node:fs';
import path from 'node:path';

/** Normalized project metadata loaded from the Antigravity projects cache. */
export interface CachedProjectInfo {
  cwd: string;
  title?: string;
  repoRoot?: string;
  branch?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractProjectEntry(
  raw: unknown,
  fallbackKey?: string,
): CachedProjectInfo | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }

  const rawPath =
    getNonEmptyString(raw.cwd) ??
    getNonEmptyString(raw.path) ??
    getNonEmptyString(raw.root) ??
    getNonEmptyString(raw.dir) ??
    getNonEmptyString(raw.projectPath) ??
    (fallbackKey && path.isAbsolute(fallbackKey)
      ? getNonEmptyString(fallbackKey)
      : undefined);

  if (!rawPath) {
    return undefined;
  }

  const cwd = path.resolve(rawPath);
  const title = getNonEmptyString(raw.title) ?? getNonEmptyString(raw.name);
  const rawRepoRoot =
    getNonEmptyString(raw.repoRoot) ?? getNonEmptyString(raw.repo_root);
  const repoRoot = rawRepoRoot ? path.resolve(rawRepoRoot) : undefined;
  const branch = getNonEmptyString(raw.branch);

  const info: CachedProjectInfo = { cwd };
  if (title !== undefined) {
    info.title = title;
  }
  if (repoRoot !== undefined) {
    info.repoRoot = repoRoot;
  }
  if (branch !== undefined) {
    info.branch = branch;
  }
  return info;
}

function collectEntries(
  entries: unknown[],
  result: Map<string, CachedProjectInfo>,
): void {
  for (const item of entries) {
    const info = extractProjectEntry(item);
    if (info) {
      result.set(info.cwd, info);
    }
  }
}

function collectRecordEntries(
  record: Record<string, unknown>,
  result: Map<string, CachedProjectInfo>,
): void {
  for (const [key, value] of Object.entries(record)) {
    const info = extractProjectEntry(value, key);
    if (info) {
      result.set(info.cwd, info);
    }
  }
}

/**
 * Loads and normalizes project metadata from Antigravity's projects.json cache.
 * Missing or malformed cache files are ignored gracefully.
 */
export function loadProjectsCache(
  cachePath: string,
): Map<string, CachedProjectInfo> {
  const result = new Map<string, CachedProjectInfo>();

  let rawContent: string;
  try {
    rawContent = fs.readFileSync(cachePath, 'utf8');
  } catch (error) {
    const code =
      error instanceof Error && 'code' in error
        ? (error as NodeJS.ErrnoException).code
        : undefined;
    if (code !== 'ENOENT') {
      console.warn(
        `[daemon] Failed to read projects cache at "${cachePath}":`,
        error,
      );
    }
    return result;
  }

  if (rawContent.trim().length === 0) {
    return result;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch (error) {
    console.warn(
      `[daemon] Ignoring malformed projects cache JSON at "${cachePath}":`,
      error,
    );
    return result;
  }

  if (Array.isArray(parsed)) {
    collectEntries(parsed, result);
    return result;
  }

  if (!isRecord(parsed)) {
    console.warn(
      `[daemon] Ignoring unexpected projects cache shape at "${cachePath}"`,
    );
    return result;
  }

  if (Array.isArray(parsed.projects)) {
    collectEntries(parsed.projects, result);
    return result;
  }

  if (isRecord(parsed.projects)) {
    collectRecordEntries(parsed.projects, result);
    return result;
  }

  collectRecordEntries(parsed, result);
  return result;
}

/**
 * Finds the best matching cached project for a working directory by exact
 * normalized path first, then deepest ancestor directory.
 */
export function findMatchingProject(
  cwd: string,
  projects: ReadonlyMap<string, CachedProjectInfo>,
): CachedProjectInfo | undefined {
  const normalizedCwd = path.resolve(cwd);
  const exact = projects.get(normalizedCwd);
  if (exact) {
    return exact;
  }

  let bestMatch: CachedProjectInfo | undefined;
  for (const project of projects.values()) {
    const root = path.parse(project.cwd).root;
    const isAncestor =
      project.cwd === root
        ? normalizedCwd.startsWith(project.cwd)
        : normalizedCwd.startsWith(`${project.cwd}${path.sep}`);

    if (
      isAncestor &&
      (!bestMatch || project.cwd.length > bestMatch.cwd.length)
    ) {
      bestMatch = project;
    }
  }

  return bestMatch;
}
