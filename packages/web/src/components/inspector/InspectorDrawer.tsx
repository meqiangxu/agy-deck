import { type SessionState } from '@agy-deck/shared';
import { X } from 'lucide-react';
import { type KeyboardEvent, memo, useEffect, useMemo, useRef } from 'react';
import { EMPTY_SESSION_ACTIVITIES } from '../../lib/activity-feed.js';
import {
  type InspectorTab,
  useDashboardStore,
} from '../../store/dashboard-store.js';
import { CodeDiffTab, type SessionDiffFetcher } from './CodeDiffTab.js';
import { InspectorHeader } from './InspectorHeader.js';
import { LiveActivityTab } from './LiveActivityTab.js';
import { QuickReplyTab, type SessionReplySender } from './QuickReplyTab.js';

/** Props for the right-hand Session Inspector Drawer. */
export interface InspectorDrawerProps {
  readonly diffFetcher?: SessionDiffFetcher;
  readonly onSendReply?: SessionReplySender;
}

const TABS: ReadonlyArray<{
  readonly id: InspectorTab;
  readonly label: string;
}> = [
  { id: 'activity', label: 'Live Activity' },
  { id: 'diff', label: 'Code Diff' },
  { id: 'reply', label: 'Quick Reply' },
];

const InspectorActivityPanel = memo(function InspectorActivityPanel({
  sessionId,
}: {
  readonly sessionId: string;
}) {
  const activities = useDashboardStore(
    (s) => s.activityBySessionId[sessionId] ?? EMPTY_SESSION_ACTIVITIES,
  );
  const approvals = useDashboardStore((s) => s.approvals);
  const allApprovals = useMemo(() => Object.values(approvals), [approvals]);

  return (
    <LiveActivityTab
      sessionId={sessionId}
      activities={activities}
      approvals={allApprovals}
    />
  );
});

function InspectorDiffPanel({
  session,
  diffFetcher,
}: {
  readonly session: SessionState;
  readonly diffFetcher?: SessionDiffFetcher;
}) {
  const sessions = useDashboardStore((s) => s.sessions);
  const allSessions = useMemo(() => Object.values(sessions), [sessions]);

  return (
    <CodeDiffTab
      session={session}
      allSessions={allSessions}
      diffFetcher={diffFetcher}
    />
  );
}

interface InspectorDrawerContentProps extends InspectorDrawerProps {
  readonly selectedSessionId: string;
}

function InspectorDrawerContent({
  selectedSessionId,
  diffFetcher,
  onSendReply,
}: InspectorDrawerContentProps) {
  const inspectorTab = useDashboardStore((s) => s.inspectorTab);
  const session = useDashboardStore((s) => s.sessions[selectedSessionId]);
  const parentSessionId = session?.parentSessionId;
  const parentSession = useDashboardStore((s) =>
    parentSessionId !== undefined ? s.sessions[parentSessionId] : undefined,
  );
  const isNewSessionModalOpen = useDashboardStore(
    (s) => s.isNewSessionModalOpen,
  );
  const handoffSessionId = useDashboardStore((s) => s.handoffSessionId);
  const openHandoff = useDashboardStore((s) => s.openHandoff);
  const selectSession = useDashboardStore((s) => s.selectSession);
  const setInspectorTab = useDashboardStore((s) => s.setInspectorTab);
  const closeInspector = useDashboardStore((s) => s.closeInspector);
  const recordQuickReply = useDashboardStore((s) => s.recordQuickReply);

  const tabRefs = useRef<
    Partial<Record<InspectorTab, HTMLButtonElement | null>>
  >({});

  useEffect(() => {
    if (isNewSessionModalOpen || handoffSessionId !== null) {
      return;
    }

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing
      ) {
        return;
      }
      closeInspector();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isNewSessionModalOpen, handoffSessionId, closeInspector]);

  const handleTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ) => {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % TABS.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + TABS.length) % TABS.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = TABS.length - 1;
    }

    if (nextIndex === null) {
      return;
    }

    const nextTab = TABS[nextIndex];
    if (!nextTab) {
      return;
    }
    event.preventDefault();
    setInspectorTab(nextTab.id);
    tabRefs.current[nextTab.id]?.focus();
  };

  return (
    <aside
      role="dialog"
      aria-label="Session Inspector"
      data-testid="inspector-drawer"
      className="fixed inset-y-0 right-0 z-40 flex w-full flex-col border-l border-slate-800 bg-slate-900 shadow-2xl md:w-[45vw] md:min-w-[380px] md:max-w-[760px]"
    >
      {session === undefined ? (
        <div className="flex h-full flex-col">
          <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
            <h2 className="text-base font-semibold text-slate-100">
              Session Inspector
            </h2>
            <button
              type="button"
              onClick={closeInspector}
              aria-label="Close inspector"
              className="rounded-md p-1.5 text-slate-400 transition hover:bg-slate-800 hover:text-slate-100"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm text-slate-300">
              Session no longer available.
            </p>
            <button
              type="button"
              onClick={closeInspector}
              className="rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              Close
            </button>
          </div>
        </div>
      ) : (
        <>
          <InspectorHeader
            session={session}
            parentSession={parentSession}
            onSelectSession={(parentId) => {
              selectSession(parentId);
            }}
            onHandoff={openHandoff}
            onClose={closeInspector}
          />

          <div
            role="tablist"
            aria-label="Inspector tabs"
            className="flex border-b border-slate-800 bg-slate-950/60 px-5"
          >
            {TABS.map((tab, index) => {
              const isActive = inspectorTab === tab.id;
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    tabRefs.current[tab.id] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`inspector-tab-${tab.id}`}
                  aria-selected={isActive}
                  aria-controls={`inspector-panel-${tab.id}`}
                  tabIndex={isActive ? 0 : -1}
                  onClick={() => {
                    setInspectorTab(tab.id);
                  }}
                  onKeyDown={(event) => {
                    handleTabKeyDown(event, index);
                  }}
                  className={`border-b-2 px-4 py-2.5 text-sm font-medium transition focus:outline-none ${
                    isActive
                      ? 'border-sky-400 text-sky-300'
                      : 'border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div
            role="tabpanel"
            id={`inspector-panel-${inspectorTab}`}
            aria-labelledby={`inspector-tab-${inspectorTab}`}
            className="flex-1 overflow-y-auto p-5"
          >
            {inspectorTab === 'activity' && (
              <InspectorActivityPanel sessionId={session.id} />
            )}
            {inspectorTab === 'diff' && (
              <InspectorDiffPanel
                key={session.id}
                session={session}
                diffFetcher={diffFetcher}
              />
            )}
            {inspectorTab === 'reply' && (
              <QuickReplyTab
                session={session}
                onSendReply={onSendReply}
                onReplyRecorded={recordQuickReply}
              />
            )}
          </div>
        </>
      )}
    </aside>
  );
}

/**
 * 45%-width right-hand slide-over drawer with WAI-ARIA tabs for Live Activity,
 * Code Diff, and Quick Reply, plus Escape-to-close support.
 */
export function InspectorDrawer({
  diffFetcher,
  onSendReply,
}: InspectorDrawerProps) {
  const selectedSessionId = useDashboardStore((s) => s.selectedSessionId);

  if (selectedSessionId === null) {
    return null;
  }

  return (
    <InspectorDrawerContent
      selectedSessionId={selectedSessionId}
      diffFetcher={diffFetcher}
      onSendReply={onSendReply}
    />
  );
}
