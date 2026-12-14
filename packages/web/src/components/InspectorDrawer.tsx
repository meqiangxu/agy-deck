import { X } from 'lucide-react';
import { useEffect } from 'react';
import {
  type InspectorTab,
  useDashboardStore,
} from '../store/dashboard-store.js';

const INSPECTOR_TABS: Array<{ id: InspectorTab; label: string }> = [
  { id: 'activity', label: 'Live Activity' },
  { id: 'diff', label: 'Code Diff' },
  { id: 'reply', label: 'Quick Reply' },
];

/** Slide-over right drawer (~45% viewport width) inspecting a session. */
export function InspectorDrawer() {
  const selectedSessionId = useDashboardStore(
    (state) => state.selectedSessionId,
  );
  const sessions = useDashboardStore((state) => state.sessions);
  const inspectorTab = useDashboardStore((state) => state.inspectorTab);
  const isNewSessionModalOpen = useDashboardStore(
    (state) => state.isNewSessionModalOpen,
  );
  const setInspectorTab = useDashboardStore((state) => state.setInspectorTab);
  const closeInspector = useDashboardStore((state) => state.closeInspector);

  const session =
    selectedSessionId !== null ? sessions[selectedSessionId] : undefined;

  useEffect(() => {
    if (session === undefined || isNewSessionModalOpen) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        closeInspector();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [session, isNewSessionModalOpen, closeInspector]);

  if (session === undefined) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <div
        aria-hidden="true"
        onClick={() => {
          closeInspector();
        }}
        className="fixed inset-0 bg-black/50 backdrop-blur-[1px]"
      />
      <aside
        aria-label="Session Inspector"
        className="relative z-10 flex h-full w-full flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl md:w-[45vw] md:min-w-[380px]"
      >
        <div className="flex items-start justify-between border-b border-zinc-800 px-5 py-4">
          <div className="min-w-0 pr-4">
            <h2 className="truncate text-base font-semibold text-zinc-100">
              {session.title || session.id}
            </h2>
            <p className="mt-0.5 truncate font-mono text-xs text-zinc-400">
              {session.cwd}
            </p>
          </div>
          <button
            type="button"
            aria-label="Close inspector"
            onClick={() => {
              closeInspector();
            }}
            className="rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div
          role="tablist"
          aria-label="Inspector tabs"
          className="flex border-b border-zinc-800 px-5"
        >
          {INSPECTOR_TABS.map((tab) => {
            const isSelected = inspectorTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => {
                  setInspectorTab(tab.id);
                }}
                className={`border-b-2 px-3 py-2.5 text-xs font-medium transition ${
                  isSelected
                    ? 'border-indigo-500 text-zinc-100'
                    : 'border-transparent text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex-1 overflow-y-auto p-5 text-sm text-zinc-300">
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-4">
            <div className="text-xs font-semibold uppercase tracking-wider text-zinc-500">
              Status
            </div>
            <div className="mt-1 font-mono text-xs text-zinc-200">
              {session.status} — {session.currentAction || 'Idle'}
            </div>
            <div className="mt-3 text-xs text-zinc-400">
              Dirty files: {session.dirtyFiles.length} · Context usage:{' '}
              {session.contextUsagePct}%
            </div>
          </div>
        </div>
      </aside>
    </div>
  );
}
