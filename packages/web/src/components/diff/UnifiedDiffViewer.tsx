import { type SessionDiffResponse } from '@agy-deck/shared';
import { parse as parseUnifiedDiff } from 'diff2html';
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { normalizePosixPath } from '../../lib/repo-grouping.js';
import { dashboardStore } from '../../store/dashboard-store.js';
import { useDashboardTransport } from '../../transport/registry.js';

export const MAX_DIFF_PREVIEW_CHARS = 100_000;
export const MAX_UNTRACKED_PREVIEW_CHARS = 50_000;
export const MAX_INITIAL_EXPANDED_FILES = 10;
export const MAX_INITIAL_EXPANDED_LINES = 300;

/** Neutral palette tone for {@link UnifiedDiffViewer}. */
export type DiffViewerTone = 'slate' | 'zinc';

interface DiffToneClasses {
  readonly card: string;
  readonly cardHeader: string;
  readonly icon: string;
  readonly fileName: string;
  readonly statusBadge: string;
  readonly emptyText: string;
  readonly blockDivider: string;
  readonly hunkHeader: string;
  readonly gutter: string;
  readonly contextLine: string;
  readonly rawPre: string;
  readonly noHunks: string;
  readonly untrackedHeading: string;
  readonly untrackedCard: string;
  readonly untrackedPre: string;
}

const DIFF_TONE_CLASSES: Record<DiffViewerTone, DiffToneClasses> = {
  slate: {
    card: 'border-slate-800 bg-slate-950',
    cardHeader: 'border-slate-800/80 bg-slate-900/70 hover:bg-slate-900',
    icon: 'text-slate-400',
    fileName: 'text-slate-100',
    statusBadge: 'border-slate-700 bg-slate-800 text-slate-300',
    emptyText: 'text-slate-400',
    blockDivider: 'divide-slate-800/60',
    hunkHeader: 'bg-slate-900/50 text-sky-300/80',
    gutter: 'border-slate-800/60 text-slate-500',
    contextLine: 'text-slate-300',
    rawPre: 'border-slate-800 bg-slate-950 text-slate-200',
    noHunks: 'border-slate-800 bg-slate-900/40 text-slate-400',
    untrackedHeading: 'text-slate-400',
    untrackedCard: 'border-slate-800 bg-slate-950/80',
    untrackedPre: 'text-slate-300',
  },
  zinc: {
    card: 'border-zinc-800 bg-zinc-950',
    cardHeader: 'border-zinc-800/80 bg-zinc-900/70 hover:bg-zinc-900',
    icon: 'text-zinc-400',
    fileName: 'text-zinc-100',
    statusBadge: 'border-zinc-700 bg-zinc-800 text-zinc-300',
    emptyText: 'text-zinc-400',
    blockDivider: 'divide-zinc-800/60',
    hunkHeader: 'bg-zinc-900/50 text-sky-300/80',
    gutter: 'border-zinc-800/60 text-zinc-500',
    contextLine: 'text-zinc-300',
    rawPre: 'border-zinc-800 bg-zinc-950 text-zinc-200',
    noHunks: 'border-zinc-800 bg-zinc-900/40 text-zinc-400',
    untrackedHeading: 'text-zinc-400',
    untrackedCard: 'border-zinc-800 bg-zinc-950/80',
    untrackedPre: 'text-zinc-300',
  },
};

type ParsedDiffFile = ReturnType<typeof parseUnifiedDiff>[number];
type ParsedDiffLine = ParsedDiffFile['blocks'][number]['lines'][number];

interface TruncatedPreview {
  readonly text: string;
  readonly truncated: boolean;
  readonly omittedChars: number;
}

/**
 * Truncates preview text to `maxChars` without splitting UTF-16 surrogate
 * pairs.
 */
export function truncatePreviewText(
  content: string,
  maxChars: number,
): TruncatedPreview {
  if (content.length <= maxChars) {
    return { text: content, truncated: false, omittedChars: 0 };
  }
  let end = maxChars;
  if (end > 0) {
    const code = content.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return {
    text: content.slice(0, end),
    truncated: true,
    omittedChars: content.length - end,
  };
}

function stripTrailingCr(content: string, index: number): number {
  if (index > 0 && content.charCodeAt(index - 1) === 0x0d) {
    return index - 1;
  }
  return index;
}

function isCompleteFileSegment(segment: string): boolean {
  const lines = segment.split(/\r?\n/);
  let seenHunkHeader = false;
  for (const line of lines) {
    if (/^Binary files .* differ$/.test(line) || line === 'GIT binary patch') {
      return true;
    }
    if (line.startsWith('@@ ')) {
      seenHunkHeader = true;
      continue;
    }
    if (
      seenHunkHeader &&
      (line.startsWith('+') ||
        line.startsWith('-') ||
        line.startsWith(' ') ||
        line.startsWith('\\'))
    ) {
      return true;
    }
  }
  return false;
}

function isDanglingHeaderLine(line: string): boolean {
  return (
    line.startsWith('@@ ') || line.startsWith('--- ') || line.startsWith('+++ ')
  );
}

/**
 * Truncates unified diff text to at most `maxChars` on a newline boundary and
 * drops incomplete trailing file or hunk headers so `diff2html` never renders
 * corrupted trailing cards. Falls back to surrogate-safe character slicing when
 * no newline exists before the limit.
 */
export function truncateUnifiedDiffText(
  content: string,
  maxChars: number,
): TruncatedPreview {
  if (content.length <= maxChars) {
    return { text: content, truncated: false, omittedChars: 0 };
  }

  let limit = maxChars;
  if (limit > 0) {
    const code = content.charCodeAt(limit - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      limit -= 1;
    }
  }

  let end = limit;
  let snappedToNewline = false;
  if (content.charCodeAt(limit) === 0x0a) {
    end = stripTrailingCr(content, limit);
    snappedToNewline = true;
  } else {
    const lastNewline = content.lastIndexOf('\n', limit - 1);
    if (lastNewline > 0) {
      end = stripTrailingCr(content, lastNewline);
      snappedToNewline = true;
    }
  }

  if (snappedToNewline) {
    const startsNextFile =
      content.startsWith('\ndiff --git ', end) ||
      content.startsWith('\r\ndiff --git ', end);

    if (!startsNextFile) {
      const lastFileStart = content.lastIndexOf('\ndiff --git ', end - 1);
      if (lastFileStart > 0) {
        const trailingSegment = content.slice(lastFileStart + 1, end);
        if (!isCompleteFileSegment(trailingSegment)) {
          end = stripTrailingCr(content, lastFileStart);
        }
      }
    }

    while (end > 0) {
      const prevNewline = content.lastIndexOf('\n', end - 1);
      if (prevNewline <= 0) {
        break;
      }
      const lastLine = content.slice(prevNewline + 1, end);
      if (!isDanglingHeaderLine(lastLine)) {
        break;
      }
      end = stripTrailingCr(content, prevNewline);
    }
  }

  return {
    text: content.slice(0, end),
    truncated: true,
    omittedChars: content.length - end,
  };
}

/**
 * Computes initial per-file collapsed state so at most `maxExpandedFiles`
 * files and `maxExpandedLines` diff lines are expanded on first render.
 */
export function computeInitialCollapsedFiles(
  files: readonly ParsedDiffFile[],
  maxExpandedFiles = MAX_INITIAL_EXPANDED_FILES,
  maxExpandedLines = MAX_INITIAL_EXPANDED_LINES,
): boolean[] {
  let expandedFiles = 0;
  let expandedLines = 0;
  return files.map((file) => {
    let lineCount = 0;
    for (const block of file.blocks) {
      lineCount += block.lines.length;
    }
    if (
      expandedFiles < maxExpandedFiles &&
      expandedLines + lineCount <= maxExpandedLines
    ) {
      expandedFiles += 1;
      expandedLines += lineCount;
      return false;
    }
    return true;
  });
}

function getDisplayFileName(file: ParsedDiffFile): string {
  if (file.isRename && file.oldName !== file.newName) {
    return `${file.oldName} → ${file.newName}`;
  }
  if (file.isDeleted) {
    return file.oldName;
  }
  return file.newName !== '/dev/null' ? file.newName : file.oldName;
}

function getFileStatusLabel(file: ParsedDiffFile): string | null {
  if (file.isBinary) {
    return 'Binary';
  }
  if (file.isNew) {
    return 'New';
  }
  if (file.isDeleted) {
    return 'Deleted';
  }
  if (file.isRename) {
    return 'Renamed';
  }
  return null;
}

function getLineClassName(
  line: ParsedDiffLine,
  toneClasses: DiffToneClasses,
): string {
  const kind: string = line.type;
  if (kind === 'insert') {
    return 'bg-emerald-950/40 text-emerald-200';
  }
  if (kind === 'delete') {
    return 'bg-rose-950/40 text-rose-200';
  }
  return toneClasses.contextLine;
}

function safeParseUnifiedDiff(rawDiff: string): ParsedDiffFile[] {
  if (rawDiff.trim().length === 0) {
    return [];
  }
  try {
    const parsed = parseUnifiedDiff(rawDiff);
    const hasRenderable = parsed.some(
      (file) =>
        file.blocks.length > 0 ||
        (file.isBinary ?? false) ||
        (file.isRename ?? false) ||
        (file.isDeleted ?? false) ||
        (file.isNew ?? false),
    );
    return hasRenderable ? parsed : [];
  } catch {
    return [];
  }
}

function resolveOpenableFilePath(
  baseDir: string | undefined,
  rawFilePath: string,
): string | null {
  const trimmedBase = baseDir?.trim() ?? '';
  const trimmedFile = rawFilePath.trim();
  if (
    trimmedBase.length === 0 ||
    trimmedFile.length === 0 ||
    trimmedFile === '/dev/null'
  ) {
    return null;
  }

  const normalizedBase = normalizePosixPath(trimmedBase).replace(/\/+$/, '');
  // diff2html and Git status both supply worktree-relative names.
  const normalizedRel = normalizePosixPath(trimmedFile);
  if (normalizedRel.length === 0 || normalizedRel.startsWith('/')) {
    return null;
  }

  const segments = normalizedRel.split('/');
  if (segments.some((segment) => segment === '..')) {
    return null;
  }

  const cleanSegments = segments.filter(
    (segment) => segment.length > 0 && segment !== '.',
  );
  if (cleanSegments.length === 0) {
    return null;
  }

  const joined = `${normalizedBase}/${cleanSegments.join('/')}`;
  const expectedPrefix = normalizedBase.endsWith('/')
    ? normalizedBase
    : `${normalizedBase}/`;
  return joined.startsWith(expectedPrefix) ? joined : null;
}

interface DiffFileCardProps {
  readonly file: ParsedDiffFile;
  readonly fileKey: string;
  readonly toneClasses: DiffToneClasses;
  readonly collapsed: boolean;
  readonly onToggle: () => void;
  readonly openTargetPath: string | null;
  readonly onOpenFile: ((filePath: string) => void) | null;
}

function DiffFileCard({
  file,
  fileKey,
  toneClasses,
  collapsed,
  onToggle,
  openTargetPath,
  onOpenFile,
}: DiffFileCardProps) {
  const displayName = getDisplayFileName(file);
  const statusLabel = getFileStatusLabel(file);

  return (
    <div
      data-testid="diff-file-card"
      className={`overflow-hidden rounded-lg border ${toneClasses.card}`}
    >
      <div
        className={`flex w-full items-center justify-between gap-2 border-b px-3 py-2 transition ${toneClasses.cardHeader}`}
      >
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={!collapsed}
          className="flex min-w-0 flex-1 items-center justify-between gap-3 text-left"
        >
          <span className="flex min-w-0 items-center gap-2">
            {collapsed ? (
              <ChevronRight
                className={`h-3.5 w-3.5 shrink-0 ${toneClasses.icon}`}
                aria-hidden="true"
              />
            ) : (
              <ChevronDown
                className={`h-3.5 w-3.5 shrink-0 ${toneClasses.icon}`}
                aria-hidden="true"
              />
            )}
            <span
              className={`truncate font-mono text-xs font-medium ${toneClasses.fileName}`}
            >
              {displayName}
            </span>
            {statusLabel !== null && (
              <span
                className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide ${toneClasses.statusBadge}`}
              >
                {statusLabel}
              </span>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-2 font-mono text-xs">
            <span className="text-emerald-400">+{file.addedLines}</span>
            <span className="text-rose-400">-{file.deletedLines}</span>
          </span>
        </button>

        {onOpenFile !== null && openTargetPath !== null && !file.isDeleted && (
          <button
            type="button"
            onClick={() => {
              onOpenFile(openTargetPath);
            }}
            aria-label={`Open ${displayName} in Side Pane`}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[11px] font-medium text-zinc-200 transition hover:bg-zinc-700"
          >
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
            <span>Open in Side Pane</span>
          </button>
        )}
      </div>

      {!collapsed && (
        <div className="overflow-x-auto">
          {file.isBinary ? (
            <p className={`px-3 py-2.5 text-xs ${toneClasses.emptyText}`}>
              Binary file changed.
            </p>
          ) : file.blocks.length === 0 ? (
            <p className={`px-3 py-2.5 text-xs ${toneClasses.emptyText}`}>
              No line changes.
            </p>
          ) : (
            <div
              className={`divide-y font-mono text-xs ${toneClasses.blockDivider}`}
            >
              {file.blocks.map((block, blockIndex) => (
                <div key={`${fileKey}-block-${String(blockIndex)}`}>
                  <div
                    className={`px-3 py-1 text-[11px] ${toneClasses.hunkHeader}`}
                  >
                    {block.header}
                  </div>
                  <div>
                    {block.lines.map((line, lineIndex) => (
                      <div
                        key={`${fileKey}-b${String(blockIndex)}-l${String(
                          lineIndex,
                        )}`}
                        className={`flex leading-5 ${getLineClassName(
                          line,
                          toneClasses,
                        )}`}
                      >
                        <span
                          className={`w-10 shrink-0 select-none border-r px-2 text-right text-[11px] ${toneClasses.gutter}`}
                        >
                          {line.oldNumber ?? ''}
                        </span>
                        <span
                          className={`w-10 shrink-0 select-none border-r px-2 text-right text-[11px] ${toneClasses.gutter}`}
                        >
                          {line.newNumber ?? ''}
                        </span>
                        <span className="min-w-0 flex-1 whitespace-pre px-3">
                          {line.content}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Props for {@link UnifiedDiffViewer}. */
export interface UnifiedDiffViewerProps {
  readonly diffResponse: SessionDiffResponse;
  readonly variant?: 'compact' | 'full';
  readonly tone?: DiffViewerTone;
  readonly baseDir?: string;
  readonly onOpenFile?: (filePath: string) => unknown;
}

/**
 * Renders tracked unified diffs (parsed via `diff2html` into XSS-safe React
 * elements) alongside untracked file previews.
 */
export const UnifiedDiffViewer = memo(function UnifiedDiffViewer({
  diffResponse,
  variant = 'full',
  tone = 'slate',
  baseDir: fallbackDir,
  onOpenFile,
}: UnifiedDiffViewerProps) {
  const baseDir = diffResponse.worktreeRoot ?? fallbackDir;
  const transport = useDashboardTransport();
  const [hostOpenDisabled, setHostOpenDisabled] = useState(false);

  const canOpenInHost =
    onOpenFile !== undefined ||
    (transport.openFileInHost !== undefined &&
      transport.canOpenFileInHost?.() !== false &&
      !hostOpenDisabled);

  const openHandler = useMemo(() => {
    const resolved =
      onOpenFile ??
      (transport.openFileInHost !== undefined
        ? (filePath: string) => transport.openFileInHost?.(filePath)
        : undefined);
    if (
      resolved === undefined ||
      !canOpenInHost ||
      (baseDir?.trim() ?? '').length === 0
    ) {
      return null;
    }
    return (filePath: string): void => {
      void Promise.resolve(resolved(filePath))
        .then((result) => {
          if (result === false) {
            if (transport.canOpenFileInHost?.() === false) {
              setHostOpenDisabled(true);
            }
            dashboardStore
              .getState()
              .setLastError('Unable to open file in host side pane.');
          }
        })
        .catch((error: unknown) => {
          const message =
            error instanceof Error && error.message.trim().length > 0
              ? error.message
              : 'Unable to open file in host side pane.';
          dashboardStore.getState().setLastError(message);
        });
    };
  }, [onOpenFile, transport, baseDir, canOpenInHost]);

  const toneClasses = DIFF_TONE_CLASSES[tone];
  const { diff, untrackedFiles } = diffResponse;
  const hasDiffContent = diff.trim().length > 0;

  const truncatedDiff = useMemo(
    () => truncateUnifiedDiffText(diff, MAX_DIFF_PREVIEW_CHARS),
    [diff],
  );

  const parsedFiles = useMemo(
    () => safeParseUnifiedDiff(truncatedDiff.text),
    [truncatedDiff.text],
  );

  const initialCollapsed = useMemo(
    () => computeInitialCollapsedFiles(parsedFiles),
    [parsedFiles],
  );

  const [toggleState, setToggleState] = useState<{
    readonly diff: string;
    readonly overrides: Readonly<Record<string, boolean>>;
  }>({ diff, overrides: {} });
  const overrides = toggleState.diff === diff ? toggleState.overrides : {};

  const autoCollapsedCount = useMemo(
    () => initialCollapsed.filter(Boolean).length,
    [initialCollapsed],
  );

  const untrackedPreviews = useMemo(
    () =>
      untrackedFiles.map((untracked) => ({
        ...untracked,
        preview:
          !untracked.binary && untracked.content !== undefined
            ? truncatePreviewText(
                untracked.content,
                MAX_UNTRACKED_PREVIEW_CHARS,
              )
            : null,
      })),
    [untrackedFiles],
  );

  const diffScrollClass = variant === 'compact' ? 'max-h-96 overflow-auto' : '';
  const untrackedScrollClass =
    variant === 'compact' ? 'max-h-48 overflow-auto' : 'overflow-x-auto';

  return (
    <div className="space-y-4" data-testid="diff-preview-panel">
      {hasDiffContent ? (
        <div className="space-y-1.5">
          {parsedFiles.length > 0 ? (
            <div
              data-testid="unified-diff-files"
              className={`space-y-3 ${diffScrollClass}`.trim()}
            >
              {parsedFiles.map((file, index) => {
                const fileKey = `${file.oldName}->${file.newName}#${String(
                  index,
                )}`;
                const defaultCollapsed = initialCollapsed[index] ?? false;
                const isCollapsed = overrides[fileKey] ?? defaultCollapsed;
                const openTargetPath = file.isDeleted
                  ? null
                  : resolveOpenableFilePath(baseDir, file.newName);
                return (
                  <DiffFileCard
                    key={fileKey}
                    file={file}
                    fileKey={fileKey}
                    toneClasses={toneClasses}
                    collapsed={isCollapsed}
                    openTargetPath={openTargetPath}
                    onOpenFile={openHandler}
                    onToggle={() => {
                      setToggleState((prev) => {
                        const baseOverrides =
                          prev.diff === diff ? prev.overrides : {};
                        const current =
                          baseOverrides[fileKey] ?? defaultCollapsed;
                        return {
                          diff,
                          overrides: {
                            ...baseOverrides,
                            [fileKey]: !current,
                          },
                        };
                      });
                    }}
                  />
                );
              })}
            </div>
          ) : (
            <pre
              className={`${
                variant === 'compact' ? 'max-h-96' : ''
              } overflow-auto rounded-lg border p-3 font-mono text-xs leading-relaxed ${toneClasses.rawPre}`.trim()}
            >
              {truncatedDiff.text}
            </pre>
          )}
          {autoCollapsedCount > 0 && (
            <p
              data-testid="diff-auto-collapsed-notice"
              className="text-xs text-slate-400"
            >
              {autoCollapsedCount} file(s) auto-collapsed to keep rendering
              fast. Click any file header to expand.
            </p>
          )}
          {truncatedDiff.truncated && (
            <p
              data-testid="diff-truncated-notice"
              className="text-xs text-amber-300"
            >
              Diff preview truncated at{' '}
              {MAX_DIFF_PREVIEW_CHARS.toLocaleString()} characters (
              {truncatedDiff.omittedChars.toLocaleString()} characters omitted).
            </p>
          )}
        </div>
      ) : (
        <p className={`rounded-lg border p-3 text-xs ${toneClasses.noHunks}`}>
          No tracked diff hunks returned.
        </p>
      )}

      {untrackedPreviews.length > 0 && (
        <div className="space-y-2">
          <h4
            className={`text-xs font-semibold uppercase tracking-wider ${toneClasses.untrackedHeading}`}
          >
            Untracked Files ({untrackedPreviews.length})
          </h4>
          {untrackedPreviews.map((untracked) => (
            <div
              key={untracked.path}
              className={`rounded-lg border p-3 ${toneClasses.untrackedCard}`}
            >
              <div className="flex items-center justify-between gap-2">
                <p className="font-mono text-xs font-medium text-emerald-300">
                  + {untracked.path}
                </p>
                <div className="flex shrink-0 items-center gap-2">
                  {untracked.truncated === true && (
                    <span
                      data-testid="untracked-daemon-truncated-badge"
                      className="rounded border border-amber-500/40 bg-amber-950/30 px-1.5 py-0.5 text-[10px] font-medium text-amber-300"
                    >
                      Truncated by daemon
                    </span>
                  )}
                  {openHandler !== null &&
                    (() => {
                      const targetPath = resolveOpenableFilePath(
                        baseDir,
                        untracked.path,
                      );
                      if (targetPath === null) {
                        return null;
                      }
                      return (
                        <button
                          type="button"
                          onClick={() => {
                            openHandler(targetPath);
                          }}
                          aria-label={`Open ${untracked.path} in Side Pane`}
                          className="inline-flex shrink-0 items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[11px] font-medium text-zinc-200 transition hover:bg-zinc-700"
                        >
                          <ExternalLink
                            className="h-3 w-3"
                            aria-hidden="true"
                          />
                          <span>Open in Side Pane</span>
                        </button>
                      );
                    })()}
                </div>
              </div>
              {untracked.binary ? (
                <p className={`mt-1 text-xs ${toneClasses.emptyText}`}>
                  Binary file omitted.
                </p>
              ) : (
                untracked.preview !== null && (
                  <>
                    <pre
                      className={`mt-2 font-mono text-xs ${toneClasses.untrackedPre} ${untrackedScrollClass}`.trim()}
                    >
                      {untracked.preview.text}
                    </pre>
                    {untracked.preview.truncated && (
                      <p
                        data-testid="untracked-truncated-notice"
                        className="mt-1.5 text-xs text-amber-300"
                      >
                        File preview truncated at{' '}
                        {MAX_UNTRACKED_PREVIEW_CHARS.toLocaleString()}{' '}
                        characters (
                        {untracked.preview.omittedChars.toLocaleString()}{' '}
                        characters omitted).
                      </p>
                    )}
                  </>
                )
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});
