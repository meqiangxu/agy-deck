import { type SessionReplyResponse, type SessionState } from '@agy-deck/shared';
import { act, cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonApiError } from '../api/client.js';
import {
  type SessionReplySender,
  formatSessionReplyError,
  useSessionReplyComposer,
} from './useSessionReplyComposer.js';

function makeSession(
  overrides: Partial<SessionState> = {},
): Pick<SessionState, 'id' | 'status'> {
  return {
    id: 's-1',
    status: 'idle',
    ...overrides,
  };
}

interface ComposerHarnessProps {
  readonly session: Pick<SessionState, 'id' | 'status'>;
  readonly onSendReply?: SessionReplySender;
  readonly onReplyRecorded?: (
    sessionId: string,
    message: string,
    repliedAt: number,
  ) => void;
  readonly onSuccess?: (
    sessionId: string,
    message: string,
    repliedAt: number,
  ) => void;
  readonly onError?: (sessionId: string, message: string) => void;
  readonly fallbackErrorMessage?: string;
}

function ComposerHarness({
  session,
  onSendReply,
  onReplyRecorded,
  onSuccess,
  onError,
  fallbackErrorMessage,
}: ComposerHarnessProps) {
  const {
    draft,
    submitState,
    isArchived,
    isSending,
    canSubmit,
    updateDraft,
    submit,
    handleKeyDown,
  } = useSessionReplyComposer({
    session,
    onSendReply,
    onReplyRecorded,
    onSuccess,
    onError,
    fallbackErrorMessage,
  });

  return (
    <div>
      <textarea
        aria-label="Reply draft"
        value={draft}
        onChange={(event) => {
          updateDraft(event.target.value);
        }}
        onKeyDown={handleKeyDown}
        disabled={isArchived || isSending}
      />
      <button
        type="button"
        disabled={!canSubmit}
        onClick={() => {
          void submit();
        }}
      >
        Send
      </button>
      <div data-testid="submit-status">{submitState.status}</div>
      {submitState.status === 'error' && (
        <div role="alert">{submitState.message}</div>
      )}
    </div>
  );
}

describe('formatSessionReplyError', () => {
  it('formats unavailable daemon endpoints while preserving SESSION_NOT_FOUND 404', () => {
    expect(
      formatSessionReplyError(new DaemonApiError('Not implemented', 501)),
    ).toBe('Quick Reply endpoint is not available yet on the daemon.');
    expect(
      formatSessionReplyError(
        new DaemonApiError('Session not found', 404, 'SESSION_NOT_FOUND'),
      ),
    ).toBe('Session not found');
    expect(formatSessionReplyError(new Error('Network down'))).toBe(
      'Network down',
    );
    expect(formatSessionReplyError('unknown', 'Custom fallback')).toBe(
      'Custom fallback',
    );
  });
});

describe('useSessionReplyComposer', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('isolates drafts and submit state per session and resets status on draft edit', async () => {
    const user = userEvent.setup();
    const onSendReply = vi
      .fn<SessionReplySender>()
      .mockResolvedValueOnce({
        ok: true,
        sessionId: 's-1',
        repliedAt: 1_000,
      })
      .mockRejectedValueOnce(new Error('Send failed'));

    const { rerender } = render(
      <ComposerHarness
        session={makeSession({ id: 's-1' })}
        onSendReply={onSendReply}
      />,
    );

    const textarea = screen.getByLabelText('Reply draft');
    await user.type(textarea, 'Message for s-1');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(screen.getByTestId('submit-status')).toHaveTextContent('success');

    // Switch to s-2: clean draft and idle status.
    rerender(
      <ComposerHarness
        session={makeSession({ id: 's-2' })}
        onSendReply={onSendReply}
      />,
    );
    expect(screen.getByLabelText('Reply draft')).toHaveValue('');
    expect(screen.getByTestId('submit-status')).toHaveTextContent('idle');

    // Error on s-2 clears back to idle when draft is edited.
    await user.type(screen.getByLabelText('Reply draft'), 'Message for s-2');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Send failed');

    await user.type(screen.getByLabelText('Reply draft'), '!');
    expect(screen.getByTestId('submit-status')).toHaveTextContent('idle');
  });

  it('guards against same-tick double submits and archived sessions', async () => {
    const user = userEvent.setup();
    let resolveReply!: (value: SessionReplyResponse) => void;
    const onSendReply = vi.fn<SessionReplySender>(
      () =>
        new Promise((resolve) => {
          resolveReply = resolve;
        }),
    );

    const { rerender } = render(
      <ComposerHarness
        session={makeSession({ id: 's-1' })}
        onSendReply={onSendReply}
      />,
    );

    await user.type(screen.getByLabelText('Reply draft'), 'Rapid submit');
    await user.keyboard(
      '{Control>}{Enter}{/Control}{Control>}{Enter}{/Control}',
    );
    expect(onSendReply).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveReply({ ok: true, sessionId: 's-1', repliedAt: 2_000 });
      await Promise.resolve();
    });

    // Archived session cannot submit.
    rerender(
      <ComposerHarness
        session={makeSession({ id: 's-1', status: 'archived' })}
        onSendReply={onSendReply}
      />,
    );
    expect(screen.getByLabelText('Reply draft')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('still calls onReplyRecorded after unmount without calling onSuccess or onError', async () => {
    const user = userEvent.setup();
    let resolveReply!: (value: SessionReplyResponse) => void;
    const onSendReply = vi.fn<SessionReplySender>(
      () =>
        new Promise((resolve) => {
          resolveReply = resolve;
        }),
    );
    const onReplyRecorded = vi.fn();
    const onSuccess = vi.fn();
    const onError = vi.fn();

    const { unmount } = render(
      <ComposerHarness
        session={makeSession({ id: 's-1' })}
        onSendReply={onSendReply}
        onReplyRecorded={onReplyRecorded}
        onSuccess={onSuccess}
        onError={onError}
      />,
    );

    await user.type(screen.getByLabelText('Reply draft'), 'In-flight note');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    unmount();

    await act(async () => {
      resolveReply({ ok: true, sessionId: 's-1', repliedAt: 3_000 });
      await Promise.resolve();
    });

    expect(onReplyRecorded).toHaveBeenCalledWith(
      's-1',
      'In-flight note',
      3_000,
    );
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
