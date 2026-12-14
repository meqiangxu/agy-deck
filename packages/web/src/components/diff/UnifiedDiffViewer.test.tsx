import { type SessionDiffResponse } from '@agy-deck/shared';
import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_DIFF_PREVIEW_CHARS,
  MAX_UNTRACKED_PREVIEW_CHARS,
  UnifiedDiffViewer,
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
});
