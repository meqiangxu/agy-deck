import { type ApprovalRequest, type SessionState } from '@agy-deck/shared';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InspectorDrawer } from '../../components/inspector/InspectorDrawer.js';
import { dashboardStore } from '../../store/dashboard-store.js';
import { AttentionQueue } from './AttentionQueue.js';

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: 'session-1',
    title: 'Implement auth',
    cwd: '/workspace/repo',
    isWorktree: false,
    status: 'blocked',
    currentAction: 'Waiting for Bash',
    contextUsagePct: 45,
    dirtyFiles: [],
    conflictWithSessionIds: [],
    updatedAt: 1000,
    ...overrides,
  };
}

function makeApproval(
  overrides: Partial<ApprovalRequest> = {},
): ApprovalRequest {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    sessionId: 'session-1',
    cwd: '/workspace/repo',
    toolName: 'Bash',
    toolInput: { command: 'rm -rf dist && pnpm build' },
    status: 'pending',
    createdAt: 1000,
    ...overrides,
  };
}

describe('AttentionQueue', () => {
  afterEach(() => {
    dashboardStore.getState().reset();
  });
  it('renders nothing when there are no pending approvals or error sessions', () => {
    const { container } = render(
      <AttentionQueue
        approvals={[]}
        errorSessions={[]}
        sessionsById={new Map()}
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders pending approval details including full shell command', () => {
    const session = makeSession();
    const approval = makeApproval();

    render(
      <AttentionQueue
        approvals={[approval]}
        errorSessions={[]}
        sessionsById={new Map([[session.id, session]])}
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );

    expect(
      screen.getByRole('region', { name: 'Attention Queue' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Bash')).toBeInTheDocument();
    expect(screen.getByText('Implement auth')).toBeInTheDocument();
    expect(screen.getByText('/workspace/repo')).toBeInTheDocument();
    expect(screen.getByText('rm -rf dist && pnpm build')).toBeInTheDocument();
  });

  it('renders error session cards even when 0 pending approvals exist', () => {
    const errorSession = makeSession({
      id: 'err-1',
      title: 'Broken runner',
      status: 'error',
      currentAction: 'Daemon connection timed out',
    });

    render(
      <AttentionQueue
        approvals={[]}
        errorSessions={[errorSession]}
        sessionsById={new Map([[errorSession.id, errorSession]])}
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );

    expect(screen.getByText('Broken runner')).toBeInTheDocument();
    expect(screen.getByText('Daemon connection timed out')).toBeInTheDocument();
  });

  it('disables Approve & Reject while submitting and shows inline errors', () => {
    const approval = makeApproval();
    const { rerender } = render(
      <AttentionQueue
        approvals={[approval]}
        errorSessions={[]}
        sessionsById={new Map()}
        submittingApprovalIds={{ [approval.id]: true }}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: /Approve/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeDisabled();

    rerender(
      <AttentionQueue
        approvals={[approval]}
        errorSessions={[]}
        sessionsById={new Map()}
        submittingApprovalIds={{}}
        approvalErrors={{ [approval.id]: 'Network failure' }}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Network failure');
    expect(screen.getByRole('button', { name: /Approve/ })).toBeEnabled();
  });

  it('supports inline Reject with reason, whitespace trim, and Escape cancel', async () => {
    const user = userEvent.setup();
    const onReject = vi.fn();
    const approval = makeApproval();

    render(
      <AttentionQueue
        approvals={[approval]}
        errorSessions={[]}
        sessionsById={new Map()}
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={vi.fn()}
        onReject={onReject}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Reject' }));
    const input = screen.getByLabelText('Rejection reason');
    await user.type(input, 'Use pnpm clean instead');
    await user.click(screen.getByRole('button', { name: 'Confirm Reject' }));
    expect(onReject).toHaveBeenCalledWith(
      approval.id,
      'Use pnpm clean instead',
    );

    await user.clear(input);
    await user.type(input, '   ');
    await user.click(screen.getByRole('button', { name: 'Confirm Reject' }));
    expect(onReject).toHaveBeenLastCalledWith(approval.id, undefined);

    input.focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText('Rejection reason')).not.toBeInTheDocument();
  });

  it('approves top approval on body Enter, but not inside input or button', async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn();
    const approval = makeApproval();

    render(
      <AttentionQueue
        approvals={[approval]}
        errorSessions={[]}
        sessionsById={new Map()}
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={onApprove}
        onReject={vi.fn()}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );

    await user.keyboard('{Enter}');
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith(approval.id);

    const rejectButton = screen.getByRole('button', { name: 'Reject' });
    rejectButton.focus();
    await user.keyboard('{Enter}');
    expect(onApprove).toHaveBeenCalledTimes(1);

    const input = screen.getByLabelText('Rejection reason');
    input.focus();
    await user.keyboard('{Enter}');
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it('ignores repeated Enter and Enter when a dialog or ARIA widget is active', () => {
    const onApprove = vi.fn();
    const approval = makeApproval();

    render(
      <div>
        <AttentionQueue
          approvals={[approval]}
          errorSessions={[]}
          sessionsById={new Map()}
          submittingApprovalIds={{}}
          approvalErrors={{}}
          archivingSessionIds={{}}
          archiveErrors={{}}
          onApprove={onApprove}
          onReject={vi.fn()}
          onSelectSession={vi.fn()}
          onArchiveSession={vi.fn()}
        />
        <div role="tab" tabIndex={0}>
          Tab
        </div>
      </div>,
    );

    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        repeat: true,
        bubbles: true,
      }),
    );
    expect(onApprove).not.toHaveBeenCalled();

    const tab = screen.getByRole('tab');
    tab.focus();
    tab.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    expect(onApprove).not.toHaveBeenCalled();

    const nonModalDialog = document.createElement('div');
    nonModalDialog.setAttribute('role', 'dialog');
    const innerButton = document.createElement('button');
    innerButton.type = 'button';
    nonModalDialog.appendChild(innerButton);
    document.body.appendChild(nonModalDialog);

    // Enter inside a non-modal dialog is ignored.
    innerButton.focus();
    innerButton.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    expect(onApprove).not.toHaveBeenCalled();

    // Enter outside a non-modal dialog still approves.
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    expect(onApprove).toHaveBeenCalledTimes(1);
    nonModalDialog.remove();

    // Enter when a modal dialog (aria-modal="true") is present is blocked.
    const modalDialog = document.createElement('div');
    modalDialog.setAttribute('role', 'dialog');
    modalDialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(modalDialog);
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    expect(onApprove).toHaveBeenCalledTimes(1);
    modalDialog.remove();
  });

  it('hides Enter hints and blocks Enter when isModalOpen is true', () => {
    const onApprove = vi.fn();
    const approval = makeApproval();

    render(
      <AttentionQueue
        approvals={[approval]}
        errorSessions={[]}
        sessionsById={new Map()}
        isModalOpen={true}
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={onApprove}
        onReject={vi.fn()}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );

    expect(
      screen.queryByText(/to approve top request/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Enter')).not.toBeInTheDocument();

    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('suppresses Enter-to-approve and hints while Reject form is open and restores on cancel/resolution', async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn();
    const first = makeApproval({ id: '00000000-0000-4000-8000-000000000001' });
    const second = makeApproval({
      id: '00000000-0000-4000-8000-000000000002',
    });

    const { rerender } = render(
      <AttentionQueue
        approvals={[first, second]}
        errorSessions={[]}
        sessionsById={new Map()}
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={onApprove}
        onReject={vi.fn()}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );

    expect(screen.getByText(/to approve top request/i)).toBeInTheDocument();
    expect(screen.getAllByText('Enter').length).toBeGreaterThan(0);

    // Open Reject form on the first approval.
    const [firstRejectButton] = screen.getAllByRole('button', {
      name: 'Reject',
    });
    expect(firstRejectButton).toBeDefined();
    if (firstRejectButton) {
      await user.click(firstRejectButton);
    }

    expect(
      screen.queryByText(/to approve top request/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Enter')).not.toBeInTheDocument();

    // IME Escape inside Reject input does not close the Reject form.
    const reasonInput = screen.getByLabelText('Rejection reason');
    fireEvent.keyDown(reasonInput, { key: 'Escape', isComposing: true });
    expect(screen.getByLabelText('Rejection reason')).toBeInTheDocument();

    // Blurring the Reject input and pressing Enter on document.body must not
    // approve.
    reasonInput.blur();
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    expect(onApprove).not.toHaveBeenCalled();

    // Canceling via Escape restores Enter hints and Enter-to-approve.
    reasonInput.focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText('Rejection reason')).not.toBeInTheDocument();
    expect(screen.getByText(/to approve top request/i)).toBeInTheDocument();

    // Open Reject form again, then resolve/remove that approval.
    const [reopenedRejectButton] = screen.getAllByRole('button', {
      name: 'Reject',
    });
    if (reopenedRejectButton) {
      await user.click(reopenedRejectButton);
    }
    expect(
      screen.queryByText(/to approve top request/i),
    ).not.toBeInTheDocument();

    rerender(
      <AttentionQueue
        approvals={[second]}
        errorSessions={[]}
        sessionsById={new Map()}
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={onApprove}
        onReject={vi.fn()}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );

    expect(screen.getByText(/to approve top request/i)).toBeInTheDocument();
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    expect(onApprove).toHaveBeenCalledWith(second.id);
  });

  it('wires Inspect and Archive actions on ErrorSessionCard', async () => {
    const user = userEvent.setup();
    const onSelectSession = vi.fn();
    const onArchiveSession = vi.fn();
    const errorSession = makeSession({
      id: 'err-2',
      title: 'Crashed runner',
      status: 'error',
    });

    render(
      <AttentionQueue
        approvals={[]}
        errorSessions={[errorSession]}
        sessionsById={new Map([[errorSession.id, errorSession]])}
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onSelectSession={onSelectSession}
        onArchiveSession={onArchiveSession}
      />,
    );

    const errorBadge = screen.getByText('Error');
    expect(errorBadge.className).toContain('text-rose-300');
    expect(errorBadge.className).toContain('rounded-full');

    await user.click(screen.getByRole('button', { name: 'Inspect' }));
    expect(onSelectSession).toHaveBeenCalledWith('err-2');

    await user.click(screen.getByRole('button', { name: 'Archive' }));
    expect(onArchiveSession).toHaveBeenCalledWith('err-2');
  });

  it('switches focused approval card on click, approves on Enter, and falls back on removal', async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn();
    const a1 = makeApproval({ id: '00000000-0000-4000-8000-000000000001' });
    const a2 = makeApproval({ id: '00000000-0000-4000-8000-000000000002' });

    const { rerender } = render(
      <AttentionQueue
        approvals={[a1, a2]}
        errorSessions={[]}
        sessionsById={new Map()}
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={onApprove}
        onReject={vi.fn()}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );

    const card1 = screen.getByTestId(`approval-card-${a1.id}`);
    const card2 = screen.getByTestId(`approval-card-${a2.id}`);
    expect(card1).toHaveAttribute('data-focused', 'true');
    expect(card2).toHaveAttribute('data-focused', 'false');

    await user.click(card2);
    expect(card2).toHaveAttribute('data-focused', 'true');
    expect(card1).toHaveAttribute('data-focused', 'false');

    await user.keyboard('{Enter}');
    expect(onApprove).toHaveBeenCalledWith(a2.id);

    rerender(
      <AttentionQueue
        approvals={[a1]}
        errorSessions={[]}
        sessionsById={new Map()}
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={onApprove}
        onReject={vi.fn()}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );
    expect(screen.getByTestId(`approval-card-${a1.id}`)).toHaveAttribute(
      'data-focused',
      'true',
    );
  });

  it('guards against double-submit and modifier Enter keys', async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn();
    const onReject = vi.fn();
    const a1 = makeApproval();

    const { rerender } = render(
      <AttentionQueue
        approvals={[a1]}
        errorSessions={[]}
        sessionsById={new Map()}
        submittingApprovalIds={{ [a1.id]: true }}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={onApprove}
        onReject={onReject}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );

    await user.keyboard('{Enter}');
    expect(onApprove).not.toHaveBeenCalled();

    rerender(
      <AttentionQueue
        approvals={[a1]}
        errorSessions={[]}
        sessionsById={new Map()}
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={onApprove}
        onReject={onReject}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );

    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        ctrlKey: true,
        bubbles: true,
      }),
    );
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        metaKey: true,
        bubbles: true,
      }),
    );
    expect(onApprove).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Reject' }));
    rerender(
      <AttentionQueue
        approvals={[a1]}
        errorSessions={[]}
        sessionsById={new Map()}
        submittingApprovalIds={{ [a1.id]: true }}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={onApprove}
        onReject={onReject}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );
    const form = screen.getByLabelText('Rejection reason').closest('form');
    expect(form).not.toBeNull();
    if (form) {
      fireEvent.submit(form);
    }
    expect(onReject).not.toHaveBeenCalled();
  });

  it('closes Reject input on Escape without closing open InspectorDrawer', async () => {
    const user = userEvent.setup();
    const session = makeSession();
    const approval = makeApproval();

    act(() => {
      dashboardStore.getState().applyWsEvent({
        type: 'INIT_STATE',
        payload: { sessions: [session], approvals: [approval] },
      });
      dashboardStore.getState().selectSession(session.id, 'activity');
    });

    render(
      <div>
        <AttentionQueue
          approvals={[approval]}
          errorSessions={[]}
          sessionsById={new Map([[session.id, session]])}
          submittingApprovalIds={{}}
          approvalErrors={{}}
          archivingSessionIds={{}}
          archiveErrors={{}}
          onApprove={vi.fn()}
          onReject={vi.fn()}
          onSelectSession={vi.fn()}
          onArchiveSession={vi.fn()}
        />
        <InspectorDrawer />
      </div>,
    );

    expect(
      screen.getByRole('dialog', { name: 'Session Inspector' }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Reject' }));
    const input = screen.getByLabelText('Rejection reason');
    input.focus();
    await user.keyboard('{Escape}');

    expect(screen.queryByLabelText('Rejection reason')).not.toBeInTheDocument();
    expect(dashboardStore.getState().selectedSessionId).toBe(session.id);
    expect(
      screen.getByRole('dialog', { name: 'Session Inspector' }),
    ).toBeInTheDocument();
  });

  it('renders ErrorSessionCard archiving state, error alert, branch, fallbacks, and ApprovalCard Cancel/title click', async () => {
    const user = userEvent.setup();
    const onSelectSession = vi.fn();
    const session = makeSession({ id: 's-1', title: 'Parent Session' });
    const approval = makeApproval({ sessionId: session.id });
    const errSession = makeSession({
      id: 'err-fallback',
      title: '   ',
      currentAction: '   ',
      branch: 'fix/crash',
      status: 'error',
    });

    render(
      <AttentionQueue
        approvals={[approval]}
        errorSessions={[errSession]}
        sessionsById={
          new Map([
            [session.id, session],
            [errSession.id, errSession],
          ])
        }
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{ [errSession.id]: true }}
        archiveErrors={{ [errSession.id]: 'Archive failed' }}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onSelectSession={onSelectSession}
        onArchiveSession={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Parent Session' }));
    expect(onSelectSession).toHaveBeenCalledWith('s-1');

    await user.click(screen.getByRole('button', { name: 'Reject' }));
    expect(screen.getByLabelText('Rejection reason')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Rejection reason')).not.toBeInTheDocument();

    const errCard = screen.getByTestId('error-session-card-err-fallback');
    expect(errCard).toHaveTextContent('err-fallback');
    expect(errCard).toHaveTextContent('fix/crash');
    expect(errCard).toHaveTextContent('Session encountered an error');
    expect(screen.getByRole('alert')).toHaveTextContent('Archive failed');
    expect(screen.getByRole('button', { name: 'Archive' })).toBeDisabled();
  });

  it('memoizes formatted toolInput while typing in Reject input', async () => {
    const user = userEvent.setup();
    const approval = makeApproval({
      toolName: 'custom_tool',
      toolInput: { nested: { key: 'value' }, count: 2 },
    });
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    render(
      <AttentionQueue
        approvals={[approval]}
        errorSessions={[]}
        sessionsById={new Map()}
        submittingApprovalIds={{}}
        approvalErrors={{}}
        archivingSessionIds={{}}
        archiveErrors={{}}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onSelectSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );

    const countToolInputStringify = () =>
      stringifySpy.mock.calls.filter(
        ([arg]) => typeof arg === 'object' && arg !== null && 'nested' in arg,
      ).length;

    expect(countToolInputStringify()).toBe(1);

    await user.click(screen.getByRole('button', { name: 'Reject' }));
    await user.type(screen.getByLabelText('Rejection reason'), 'abcde');

    expect(countToolInputStringify()).toBe(1);
  });
});
