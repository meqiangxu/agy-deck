import { MissionControlView } from '../features/mission-control/MissionControlView.js';
import { ReviewInboxView } from '../features/review-inbox/ReviewInboxView.js';
import { useDashboardStore } from '../store/dashboard-store.js';
import { selectPendingApprovalCount } from '../store/selectors.js';
import { ReposWorktreesView } from './repos/ReposWorktreesView.js';

function MissionControlWorkspaceView() {
  const activeSessionCount = useDashboardStore(
    (state) =>
      Object.values(state.sessions).filter(
        (session) => session.status !== 'archived',
      ).length,
  );
  const pendingApprovalCount = useDashboardStore((state) =>
    selectPendingApprovalCount(state.approvals),
  );

  return (
    <section aria-label="Mission Control" className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold text-[var(--agy-text-primary)]">
            Mission Control
          </h1>
          <p className="text-sm text-[var(--agy-text-secondary)]">
            {activeSessionCount} active session(s) · {pendingApprovalCount}{' '}
            pending approval(s)
          </p>
        </div>
      </div>
      <MissionControlView />
    </section>
  );
}

/** Center workspace rendering the active dashboard view and error banner. */
export function MainWorkspace() {
  const activeView = useDashboardStore((state) => state.activeView);
  const lastError = useDashboardStore((state) => state.lastError);
  const setLastError = useDashboardStore((state) => state.setLastError);

  const renderView = () => {
    switch (activeView) {
      case 'mission-control':
        return <MissionControlWorkspaceView />;
      case 'review-inbox':
        return <ReviewInboxView />;
      case 'repos-worktrees':
        return <ReposWorktreesView />;
    }
  };

  const mainClassName =
    activeView === 'review-inbox'
      ? 'flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--color-background-primary,#09090b)]/30 p-6'
      : 'min-w-0 flex-1 overflow-y-auto bg-[var(--color-background-primary,#09090b)]/30 p-6';

  return (
    <main className={mainClassName}>
      {lastError !== null && (
        <div
          role="alert"
          className="mb-4 flex shrink-0 items-center justify-between rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-200"
        >
          <span>{lastError}</span>
          <button
            type="button"
            onClick={() => {
              setLastError(null);
            }}
            className="ml-4 text-xs font-medium text-rose-300 underline hover:text-rose-100"
          >
            Dismiss
          </button>
        </div>
      )}
      {renderView()}
    </main>
  );
}
