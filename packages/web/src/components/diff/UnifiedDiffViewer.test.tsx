import { type SessionDiffResponse } from '@agy-deck/shared';
import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dashboardStore } from '../../store/dashboard-store.js';
import {
  resetDashboardTransport,
  setDashboardTransport,
} from '../../transport/registry.js';
import { type DashboardTransport } from '../../transport/types.js';
import {
  MAX_DIFF_PREVIEW_CHARS,
  MAX_INITIAL_EXPANDED_FILES,
  MAX_INITIAL_EXPANDED_LINES,
  MAX_UNTRACKED_PREVIEW_CHARS,
  UnifiedDiffViewer,
  truncateUnifiedDiffText,
} from './UnifiedDiffViewer.js';

function makeDiffResponse(
  overrides: Partial<SessionDiffResponse> = {},
): SessionDiffResponse {
  return {
    sessionId: 's-1',
    dirtyFiles: ['src/app.ts'],
    diff: '',
    untrackedFiles: [],
    ...overrides,
  };
}

const MULTI_FILE_DIFF = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,4 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  '+const c = 4;',
  ' export { a, b };',
  'diff --git a/src/new.ts b/src/new.ts',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/src/new.ts',
  '@@ -0,0 +1,2 @@',
  '+export const created = true;',
  '+export const version = 1;',
].join('\n');

describe('UnifiedDiffViewer', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders multi-file unified diffs with file headers, stats, and line numbers', () => {
    render(
      <UnifiedDiffViewer
        diffResponse={makeDiffResponse({ diff: MULTI_FILE_DIFF })}
      />,
    );

    const filesContainer = screen.getByTestId('unified-diff-files');
    expect(filesContainer).toBeInTheDocument();

    const cards = screen.getAllByTestId('diff-file-card');
    expect(cards).toHaveLength(2);

    expect(screen.getByText('src/app.ts')).toBeInTheDocument();
    expect(screen.getByText('src/new.ts')).toBeInTheDocument();
    expect(screen.getByText('New')).toBeInTheDocument();
    expect(screen.getAllByText('+2')).toHaveLength(2);
    expect(screen.getByText('-1')).toBeInTheDocument();
    expect(screen.getByText('@@ -1,3 +1,4 @@')).toBeInTheDocument();
    expect(screen.getByText('+const b = 3;')).toBeInTheDocument();
    expect(screen.getByText('-const b = 2;')).toBeInTheDocument();
  });

  it('collapses and expands individual file cards on click', async () => {
    const user = userEvent.setup();
    render(
      <UnifiedDiffViewer
        diffResponse={makeDiffResponse({ diff: MULTI_FILE_DIFF })}
      />,
    );

    const toggle = screen.getByRole('button', { name: /src\/app\.ts/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('+const b = 3;')).toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('+const b = 3;')).not.toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('+const b = 3;')).toBeInTheDocument();
  });

  it('handles deleted, renamed, and binary diff entries', () => {
    const specialDiff = [
      'diff --git a/src/old.ts b/src/old.ts',
      'deleted file mode 100644',
      'index 1111111..0000000',
      '--- a/src/old.ts',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-export const old = 1;',
      'diff --git a/src/from.ts b/src/to.ts',
      'similarity index 100%',
      'rename from src/from.ts',
      'rename to src/to.ts',
      'diff --git a/assets/logo.png b/assets/logo.png',
      'index 1111111..2222222 100644',
      'Binary files a/assets/logo.png and b/assets/logo.png differ',
    ].join('\n');

    render(
      <UnifiedDiffViewer
        diffResponse={makeDiffResponse({ diff: specialDiff })}
      />,
    );

    expect(screen.getByText('src/old.ts')).toBeInTheDocument();
    expect(screen.getByText('Deleted')).toBeInTheDocument();
    expect(screen.getByText('src/from.ts → src/to.ts')).toBeInTheDocument();
    expect(screen.getByText('Renamed')).toBeInTheDocument();
    expect(screen.getByText('No line changes.')).toBeInTheDocument();
    expect(screen.getByText('assets/logo.png')).toBeInTheDocument();
    expect(screen.getByText('Binary')).toBeInTheDocument();
    expect(screen.getByText('Binary file changed.')).toBeInTheDocument();
  });

  it('renders untracked text, binary, daemon-truncated, and client-truncated files', () => {
    const hugeUntracked = 'u'.repeat(MAX_UNTRACKED_PREVIEW_CHARS + 25);
    render(
      <UnifiedDiffViewer
        diffResponse={makeDiffResponse({
          diff: '',
          untrackedFiles: [
            {
              path: 'notes.txt',
              content: 'hello world',
              binary: false,
            },
            {
              path: 'image.bin',
              binary: true,
            },
            {
              path: 'daemon-cut.log',
              content: 'partial log',
              binary: false,
              truncated: true,
            },
            {
              path: 'huge.txt',
              content: hugeUntracked,
              binary: false,
            },
          ],
        })}
      />,
    );

    expect(
      screen.getByText('No tracked diff hunks returned.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Untracked Files (4)')).toBeInTheDocument();
    expect(screen.getByText('+ notes.txt')).toBeInTheDocument();
    expect(screen.getByText('hello world')).toBeInTheDocument();
    expect(screen.getByText('+ image.bin')).toBeInTheDocument();
    expect(screen.getByText('Binary file omitted.')).toBeInTheDocument();
    expect(
      screen.getByTestId('untracked-daemon-truncated-badge'),
    ).toHaveTextContent('Truncated by daemon');
    expect(screen.getByTestId('untracked-truncated-notice')).toHaveTextContent(
      '25 characters omitted',
    );
  });

  it('truncates oversized tracked diffs and escapes HTML/script payloads safely', () => {
    const xssPayload = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    const xssDiff = [
      'diff --git a/src/xss.ts b/src/xss.ts',
      '--- a/src/xss.ts',
      '+++ b/src/xss.ts',
      '@@ -1 +1 @@',
      `-${xssPayload}`,
      `+${xssPayload}`,
    ].join('\n');

    const { container } = render(
      <UnifiedDiffViewer diffResponse={makeDiffResponse({ diff: xssDiff })} />,
    );

    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText(`+${xssPayload}`)).toBeInTheDocument();

    const oversizedRaw = 'x'.repeat(MAX_DIFF_PREVIEW_CHARS + 10);
    render(
      <UnifiedDiffViewer
        diffResponse={makeDiffResponse({ diff: oversizedRaw })}
      />,
    );
    expect(screen.getByTestId('diff-truncated-notice')).toHaveTextContent(
      '10 characters omitted',
    );
  });

  it('supports zinc neutral tone while defaulting to slate', () => {
    const { rerender } = render(
      <UnifiedDiffViewer
        diffResponse={makeDiffResponse({ diff: MULTI_FILE_DIFF })}
      />,
    );
    expect(screen.getAllByTestId('diff-file-card')[0]).toHaveClass(
      'border-slate-800',
    );

    rerender(
      <UnifiedDiffViewer
        diffResponse={makeDiffResponse({ diff: MULTI_FILE_DIFF })}
        tone="zinc"
      />,
    );
    expect(screen.getAllByTestId('diff-file-card')[0]).toHaveClass(
      'border-zinc-800',
    );
  });

  it('truncates unified diffs on newline boundaries without mid-hunk corruption', () => {
    const firstFile = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,3 @@',
      ' const a = 1;',
      '+const b = 2;',
      ' export { a };',
    ].join('\n');
    const secondFile = [
      'diff --git a/src/b.ts b/src/b.ts',
      'index 3333333..4444444 100644',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,2 +1,3 @@',
      ' const x = 1;',
      '+const y = 2;',
      ' export { x };',
    ].join('\n');
    const twoFiles = `${firstFile}\n${secondFile}`;

    // Cut mid-`diff --git` header of second file
    const cutMidGitHeader = truncateUnifiedDiffText(
      twoFiles,
      firstFile.length + 12,
    );
    expect(cutMidGitHeader.truncated).toBe(true);
    expect(cutMidGitHeader.text).toBe(firstFile);

    // Cut mid-`+++` header of second file drops incomplete second file header
    const cutMidPlusHeader = truncateUnifiedDiffText(
      twoFiles,
      firstFile.length + 72,
    );
    expect(cutMidPlusHeader.truncated).toBe(true);
    expect(cutMidPlusHeader.text).toBe(firstFile);

    // Cut right after a second hunk's `@@ ... @@` header drops dangling header
    const twoHunkFile = [
      firstFile,
      '@@ -20,2 +21,3 @@',
      ' const c = 3;',
      '+const d = 4;',
    ].join('\n');
    const cutAfterSecondHunkHeader = truncateUnifiedDiffText(
      twoHunkFile,
      firstFile.length + 19,
    );
    expect(cutAfterSecondHunkHeader.text).toBe(firstFile);

    // Cut mid-hunk body line snaps to prior complete line
    const cutMidBodyLine = truncateUnifiedDiffText(
      twoHunkFile,
      twoHunkFile.length - 4,
    );
    expect(cutMidBodyLine.text).toBe(
      [firstFile, '@@ -20,2 +21,3 @@', ' const c = 3;'].join('\n'),
    );

    // CRLF does not leave trailing \r
    const crlfDiff = `${firstFile.replaceAll('\n', '\r\n')}\r\n${secondFile.replaceAll('\n', '\r\n')}`;
    const crlfCut = truncateUnifiedDiffText(
      crlfDiff,
      firstFile.replaceAll('\n', '\r\n').length + 10,
    );
    expect(crlfCut.text.endsWith('\r')).toBe(false);
    expect(crlfCut.text).toBe(firstFile.replaceAll('\n', '\r\n'));

    // Single-line no-newline fallback preserves surrogate pairs
    const surrogatePair = '\uD83D\uDE00';
    const singleLine = `${'a'.repeat(9)}${surrogatePair}${'b'.repeat(10)}`;
    const surrogateCut = truncateUnifiedDiffText(singleLine, 10);
    expect(surrogateCut.truncated).toBe(true);
    expect(surrogateCut.text).toBe('a'.repeat(9));
  });

  it('auto-collapses files beyond MAX_INITIAL_EXPANDED_FILES and allows toggling', async () => {
    const user = userEvent.setup();
    const totalFiles = MAX_INITIAL_EXPANDED_FILES + 2;
    const diff = Array.from({ length: totalFiles }, (_, idx) =>
      [
        `diff --git a/src/file-${String(idx)}.ts b/src/file-${String(idx)}.ts`,
        '--- a/src/file.ts',
        '+++ b/src/file.ts',
        '@@ -1 +1,2 @@',
        ' const a = 1;',
        `+const f${String(idx)} = true;`,
      ].join('\n'),
    ).join('\n');

    render(<UnifiedDiffViewer diffResponse={makeDiffResponse({ diff })} />);

    const cards = screen.getAllByTestId('diff-file-card');
    expect(cards).toHaveLength(totalFiles);
    expect(screen.getByTestId('diff-auto-collapsed-notice')).toHaveTextContent(
      '2 file(s) auto-collapsed',
    );

    const buttons = cards.map((card) => {
      const btn = card.querySelector('button');
      if (btn === null) {
        throw new Error('Expected card button');
      }
      return btn;
    });
    for (let i = 0; i < MAX_INITIAL_EXPANDED_FILES; i += 1) {
      expect(buttons[i]).toHaveAttribute('aria-expanded', 'true');
    }
    expect(buttons[MAX_INITIAL_EXPANDED_FILES]).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(buttons[MAX_INITIAL_EXPANDED_FILES + 1]).toHaveAttribute(
      'aria-expanded',
      'false',
    );

    // Clicking an auto-collapsed file expands it
    const collapsedButton = buttons[MAX_INITIAL_EXPANDED_FILES];
    if (collapsedButton === undefined) {
      throw new Error('Expected collapsed button');
    }
    await user.click(collapsedButton);
    expect(collapsedButton).toHaveAttribute('aria-expanded', 'true');
  });

  it('auto-collapses oversized files exceeding MAX_INITIAL_EXPANDED_LINES and resets on diff change', async () => {
    const user = userEvent.setup();
    const oversizedLines = Array.from(
      { length: MAX_INITIAL_EXPANDED_LINES + 50 },
      (_, idx) => `+const line${String(idx)} = ${String(idx)};`,
    );
    const oversizedDiff = [
      'diff --git a/src/huge.ts b/src/huge.ts',
      '--- a/src/huge.ts',
      '+++ b/src/huge.ts',
      `@@ -0,0 +1,${String(oversizedLines.length)} @@`,
      ...oversizedLines,
    ].join('\n');

    const { rerender } = render(
      <UnifiedDiffViewer
        diffResponse={makeDiffResponse({ diff: oversizedDiff })}
      />,
    );

    const toggle = screen.getByTestId('diff-file-card').querySelector('button');
    if (toggle === null) {
      throw new Error('Expected toggle button');
    }
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('+const line0 = 0;')).not.toBeInTheDocument();

    // Expand manually
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('+const line0 = 0;')).toBeInTheDocument();

    // Updating diffResponse.diff resets manual overrides
    const nextOversizedDiff = `${oversizedDiff}\n+const extra = 1;`;
    rerender(
      <UnifiedDiffViewer
        diffResponse={makeDiffResponse({ diff: nextOversizedDiff })}
      />,
    );
    const resetToggle = screen
      .getByTestId('diff-file-card')
      .querySelector('button');
    if (resetToggle === null) {
      throw new Error('Expected reset toggle button');
    }
    expect(resetToggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('hides Open in Side Pane under default http-ws transport', () => {
    resetDashboardTransport();
    render(
      <UnifiedDiffViewer
        baseDir="/repo/app"
        diffResponse={makeDiffResponse({ diff: MULTI_FILE_DIFF })}
      />,
    );

    expect(
      screen.queryByRole('button', { name: /Open in Side Pane/i }),
    ).not.toBeInTheDocument();
  });

  it('keeps real a/ and b/ directories under the diff worktree root', async () => {
    const user = userEvent.setup();
    const onOpenFile = vi.fn();
    render(
      <UnifiedDiffViewer
        baseDir="/wt/pkg"
        onOpenFile={onOpenFile}
        diffResponse={makeDiffResponse({
          worktreeRoot: '/wt',
          diff: MULTI_FILE_DIFF.replaceAll('src/app.ts', 'a/app.ts'),
          untrackedFiles: [{ path: 'b/file.ts', content: 'new' }],
        })}
      />,
    );
    for (const file of ['a/app.ts', 'b/file.ts']) {
      await user.click(
        screen.getByRole('button', { name: `Open ${file} in Side Pane` }),
      );
      expect(onOpenFile).toHaveBeenLastCalledWith(`/wt/${file}`);
    }
  });

  it('shows Open in Side Pane for modified/new/untracked files and hides for deleted files', async () => {
    const user = userEvent.setup();
    const openFileInHost = vi.fn().mockResolvedValue(true);
    setDashboardTransport({
      mode: 'mcp-app',
      getSessions: vi.fn(),
      decideApproval: vi.fn(),
      archiveSession: vi.fn(),
      getSessionDiff: vi.fn(),
      postSessionReply: vi.fn(),
      handoffSession: vi.fn(),
      createSession: vi.fn(),
      seedMockData: vi.fn(),
      subscribe: vi.fn(() => () => undefined),
      openFileInHost,
    } satisfies DashboardTransport);

    const diffWithDeleted = [
      MULTI_FILE_DIFF,
      'diff --git a/src/removed.ts b/src/removed.ts',
      'deleted file mode 100644',
      'index 1111111..0000000',
      '--- a/src/removed.ts',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-export const removed = true;',
    ].join('\n');

    try {
      render(
        <UnifiedDiffViewer
          baseDir="/repo/app"
          diffResponse={makeDiffResponse({
            diff: diffWithDeleted,
            untrackedFiles: [
              { path: 'src/untracked.ts', content: 'export const u = 1;\n' },
            ],
          })}
        />,
      );

      expect(
        screen.queryByRole('button', {
          name: /Open src\/removed\.ts in Side Pane/i,
        }),
      ).not.toBeInTheDocument();

      const openModified = screen.getByRole('button', {
        name: 'Open src/app.ts in Side Pane',
      });
      await user.click(openModified);
      expect(openFileInHost).toHaveBeenCalledWith('/repo/app/src/app.ts');

      const openUntracked = screen.getByRole('button', {
        name: 'Open src/untracked.ts in Side Pane',
      });
      await user.click(openUntracked);
      expect(openFileInHost).toHaveBeenCalledWith('/repo/app/src/untracked.ts');

      // Clicking Open in Side Pane must not toggle the file card collapse.
      const toggle = screen
        .getAllByTestId('diff-file-card')[0]
        ?.querySelector('button');
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
    } finally {
      resetDashboardTransport();
    }
  });

  it('shows error feedback and hides button when host reports side pane unsupported', async () => {
    const user = userEvent.setup();
    let supported = true;
    const openFileInHost = vi.fn(() => {
      supported = false;
      return Promise.resolve(false);
    });
    dashboardStore.getState().reset();
    setDashboardTransport({
      mode: 'mcp-app',
      getSessions: vi.fn(),
      decideApproval: vi.fn(),
      archiveSession: vi.fn(),
      getSessionDiff: vi.fn(),
      postSessionReply: vi.fn(),
      handoffSession: vi.fn(),
      createSession: vi.fn(),
      seedMockData: vi.fn(),
      subscribe: vi.fn(() => () => undefined),
      openFileInHost,
      canOpenFileInHost: () => supported,
    } satisfies DashboardTransport);

    try {
      render(
        <UnifiedDiffViewer
          baseDir="/repo/app"
          diffResponse={makeDiffResponse({ diff: MULTI_FILE_DIFF })}
        />,
      );

      await user.click(
        screen.getByRole('button', { name: 'Open src/app.ts in Side Pane' }),
      );
      expect(dashboardStore.getState().lastError).toBe(
        'Unable to open file in host side pane.',
      );
      expect(
        screen.queryByRole('button', { name: /Open in Side Pane/i }),
      ).not.toBeInTheDocument();
    } finally {
      dashboardStore.getState().reset();
      resetDashboardTransport();
    }
  });
});
