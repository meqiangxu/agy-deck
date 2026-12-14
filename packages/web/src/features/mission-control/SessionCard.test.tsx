import { type SessionState } from '@agy-deck/shared';
import { render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SessionCard } from './SessionCard.js';

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: 'session-1',
    title: 'Build Mission Control',
    cwd: '/workspace/repo',
    branch: 'feat/mc',
    isWorktree: true,
    status: 'running',
    currentAction: 'Writing unit tests',
    contextUsagePct: 50,
    dirtyFiles: ['src/index.ts'],
    conflictWithSessionIds: [],
    updatedAt: 1000,
    ...overrides,
  };
}

describe('SessionCard', () => {
  it('renders title, branch, Worktree badge, and currentAction', () => {
    render(
      <SessionCard
        session={makeSession()}
        conflictTitles={[]}
        isSelected={false}
        isArchiving={false}
        onSelect={vi.fn()}
        onOpenDiff={vi.fn()}
        onHandoff={vi.fn()}
        onArchive={vi.fn()}
      />,
    );

    expect(screen.getByText('Build Mission Control')).toBeInTheDocument();
    expect(screen.getByText('feat/mc')).toBeInTheDocument();
    expect(screen.getByText('Worktree')).toBeInTheDocument();
    expect(screen.getByText('Writing unit tests')).toBeInTheDocument();
  });

  it('hides Worktree badge when isWorktree is false', () => {
    render(
      <SessionCard
        session={makeSession({ isWorktree: false })}
        conflictTitles={[]}
        isSelected={false}
        isArchiving={false}
        onSelect={vi.fn()}
        onOpenDiff={vi.fn()}
        onHandoff={vi.fn()}
        onArchive={vi.fn()}
      />,
    );

    expect(screen.queryByText('Worktree')).not.toBeInTheDocument();
  });

  it('applies normal, warning, and critical context usage thresholds', () => {
    const { rerender } = render(
      <SessionCard
        session={makeSession({ contextUsagePct: 75 })}
        conflictTitles={[]}
        isSelected={false}
        isArchiving={false}
        onSelect={vi.fn()}
        onOpenDiff={vi.fn()}
        onHandoff={vi.fn()}
        onArchive={vi.fn()}
      />,
    );

    expect(screen.getByRole('progressbar')).toHaveAttribute(
      'data-level',
      'normal',
    );
    expect(screen.getByRole('button', { name: 'Handoff' })).toHaveAttribute(
      'data-highlighted',
      'false',
    );

    rerender(
      <SessionCard
        session={makeSession({ contextUsagePct: 76 })}
        conflictTitles={[]}
        isSelected={false}
        isArchiving={false}
        onSelect={vi.fn()}
        onOpenDiff={vi.fn()}
        onHandoff={vi.fn()}
        onArchive={vi.fn()}
      />,
    );
    expect(screen.getByRole('progressbar')).toHaveAttribute(
      'data-level',
      'warning',
    );
    expect(screen.getByRole('button', { name: 'Handoff' })).toHaveAttribute(
      'data-highlighted',
      'false',
    );

    rerender(
      <SessionCard
        session={makeSession({ contextUsagePct: 90 })}
        conflictTitles={[]}
        isSelected={false}
        isArchiving={false}
        onSelect={vi.fn()}
        onOpenDiff={vi.fn()}
        onHandoff={vi.fn()}
        onArchive={vi.fn()}
      />,
    );
    expect(screen.getByRole('progressbar')).toHaveAttribute(
      'data-level',
      'warning',
    );
    expect(screen.getByRole('button', { name: 'Handoff' })).toHaveAttribute(
      'data-highlighted',
      'false',
    );

    rerender(
      <SessionCard
        session={makeSession({ contextUsagePct: 91 })}
        conflictTitles={[]}
        isSelected={false}
        isArchiving={false}
        onSelect={vi.fn()}
        onOpenDiff={vi.fn()}
        onHandoff={vi.fn()}
        onArchive={vi.fn()}
      />,
    );
    expect(screen.getByRole('progressbar')).toHaveAttribute(
      'data-level',
      'critical',
    );
    expect(screen.getByRole('button', { name: 'Handoff' })).toHaveAttribute(
      'data-highlighted',
      'true',
    );
  });

  it('renders conflict badge only when conflictTitles is non-empty', () => {
    const { rerender } = render(
      <SessionCard
        session={makeSession()}
        conflictTitles={[]}
        isSelected={false}
        isArchiving={false}
        onSelect={vi.fn()}
        onOpenDiff={vi.fn()}
        onHandoff={vi.fn()}
        onArchive={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('conflict-badge')).not.toBeInTheDocument();

    rerender(
      <SessionCard
        session={makeSession({ conflictWithSessionIds: ['s2', 's3'] })}
        conflictTitles={['Fix API', 'Update CSS']}
        isSelected={false}
        isArchiving={false}
        onSelect={vi.fn()}
        onOpenDiff={vi.fn()}
        onHandoff={vi.fn()}
        onArchive={vi.fn()}
      />,
    );
    expect(screen.getByTestId('conflict-badge')).toHaveTextContent(
      'Conflict (2): Fix API, Update CSS',
    );
  });

  it('triggers quick actions without firing onSelect', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onOpenDiff = vi.fn();
    const onHandoff = vi.fn();
    const onArchive = vi.fn();

    render(
      <SessionCard
        session={makeSession()}
        conflictTitles={[]}
        isSelected={false}
        isArchiving={false}
        onSelect={onSelect}
        onOpenDiff={onOpenDiff}
        onHandoff={onHandoff}
        onArchive={onArchive}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Diff' }));
    expect(onOpenDiff).toHaveBeenCalledWith('session-1');
    expect(onSelect).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Handoff' }));
    expect(onHandoff).toHaveBeenCalledWith('session-1');
    expect(onSelect).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Archive' }));
    expect(onArchive).toHaveBeenCalledWith('session-1');
    expect(onSelect).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('session-card-session-1'));
    expect(onSelect).toHaveBeenCalledWith('session-1');
  });

  it('disables Archive when archiving or already archived', () => {
    const { rerender } = render(
      <SessionCard
        session={makeSession()}
        conflictTitles={[]}
        isSelected={false}
        isArchiving={true}
        onSelect={vi.fn()}
        onOpenDiff={vi.fn()}
        onHandoff={vi.fn()}
        onArchive={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Archive' })).toBeDisabled();

    rerender(
      <SessionCard
        session={makeSession({ status: 'archived' })}
        conflictTitles={[]}
        isSelected={false}
        isArchiving={false}
        onSelect={vi.fn()}
        onOpenDiff={vi.fn()}
        onHandoff={vi.fn()}
        onArchive={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Archive' })).toBeDisabled();
  });

  it('renders archiveError alert, all status badges, and blank fallbacks', () => {
    const statuses: Array<{
      status: SessionState['status'];
      label: string;
    }> = [
      { status: 'blocked', label: 'Blocked' },
      { status: 'error', label: 'Error' },
      { status: 'idle', label: 'Idle' },
      { status: 'done', label: 'Done' },
      { status: 'archived', label: 'Archived' },
    ];

    const { rerender } = render(
      <SessionCard
        session={makeSession({
          id: 'fallback-id',
          title: '   ',
          currentAction: '   ',
          status: 'blocked',
        })}
        conflictTitles={[]}
        isSelected={false}
        isArchiving={false}
        archiveError="Archive failed"
        onSelect={vi.fn()}
        onOpenDiff={vi.fn()}
        onHandoff={vi.fn()}
        onArchive={vi.fn()}
      />,
    );

    expect(screen.getByText('fallback-id')).toBeInTheDocument();
    expect(screen.getByText('No active action')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Archive failed');

    for (const item of statuses) {
      rerender(
        <SessionCard
          session={makeSession({ status: item.status })}
          conflictTitles={[]}
          isSelected={false}
          isArchiving={false}
          onSelect={vi.fn()}
          onOpenDiff={vi.fn()}
          onHandoff={vi.fn()}
          onArchive={vi.fn()}
        />,
      );
      expect(screen.getByText(item.label)).toBeInTheDocument();
    }
  });

  it('renders shared StatusBadge styling for error and archived statuses', () => {
    const { rerender } = render(
      <SessionCard
        session={makeSession({ status: 'error' })}
        conflictTitles={[]}
        isSelected={false}
        isArchiving={false}
        onSelect={vi.fn()}
        onOpenDiff={vi.fn()}
        onHandoff={vi.fn()}
        onArchive={vi.fn()}
      />,
    );
    const errorBadge = screen.getByText('Error');
    expect(errorBadge.className).toContain('text-rose-300');
    expect(errorBadge.className).toContain('rounded-full');

    rerender(
      <SessionCard
        session={makeSession({ status: 'archived' })}
        conflictTitles={[]}
        isSelected={false}
        isArchiving={false}
        onSelect={vi.fn()}
        onOpenDiff={vi.fn()}
        onHandoff={vi.fn()}
        onArchive={vi.fn()}
      />,
    );
    const archivedBadge = screen.getByText('Archived');
    expect(archivedBadge.className).toContain('text-zinc-400');
    expect(archivedBadge.className).toContain('rounded-full');
  });
});
