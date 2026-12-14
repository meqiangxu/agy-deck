import { FolderGit2, Inbox, LayoutDashboard } from 'lucide-react';
import {
  InspectorDrawer,
  type InspectorDrawerProps,
} from './components/inspector/InspectorDrawer.js';
import { SessionCard } from './components/mission-control/SessionCard.js';
import { ReposWorktreesView } from './components/repos/ReposWorktreesView.js';
import { type NavTab, useDashboardStore } from './store/dashboard-store.js';

const NAV_ITEMS: ReadonlyArray<{
  readonly id: NavTab;
  readonly label: string;
}> = [
  { id: 'mission-control', label: 'Mission Control' },
  { id: 'review-inbox', label: 'Review Inbox' },
  { id: 'repos', label: 'Repos & Worktrees' },
];

/** Props for the root Dashboard App shell. */
export interface AppProps {
  readonly inspectorProps?: InspectorDrawerProps;
}

/** Root 4-zone layout shell for the agy-deck Web Dashboard. */
export function App({ inspectorProps }: AppProps) {
  const activeNav = useDashboardStore((s) => s.activeNav);
  const setActiveNav = useDashboardStore((s) => s.setActiveNav);
  const sessions = useDashboardStore((s) => s.sessions);
  const wsConnected = useDashboardStore((s) => s.wsConnected);

  const sessionList = Object.values(sessions);
  const runningCount = sessionList.filter((s) => s.status === 'running').length;
  const blockedCount = sessionList.filter((s) => s.status === 'blocked').length;

  return (
    <div className="flex min-h-screen flex-col bg-slate-950 text-slate-100">
      <header className="flex h-14 items-center justify-between border-b border-slate-800 bg-slate-900/90 px-5">
        <div className="flex items-center gap-3">
          <span className="text-sm font-bold tracking-tight text-slate-100">
            agy-deck
          </span>
          <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-xs text-emerald-300">
            {runningCount} Running
          </span>
          <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs text-amber-300">
            {blockedCount} Blocked
          </span>
        </div>

        <span
          className={`text-xs ${wsConnected ? 'text-emerald-400' : 'text-slate-400'}`}
        >
          {wsConnected ? 'Connected' : 'Disconnected'}
        </span>
      </header>

      <div className="flex flex-1">
        <nav
          aria-label="Primary navigation"
          className="w-52 shrink-0 border-r border-slate-800 bg-slate-900/50 p-3"
        >
          <ul className="space-y-1">
            {NAV_ITEMS.map((item) => {
              const isActive = activeNav === item.id;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => {
                      setActiveNav(item.id);
                    }}
                    className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium transition ${
                      isActive
                        ? 'bg-sky-500/15 text-sky-300'
                        : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
                    }`}
                  >
                    {item.id === 'mission-control' && (
                      <LayoutDashboard className="h-4 w-4" aria-hidden="true" />
                    )}
                    {item.id === 'review-inbox' && (
                      <Inbox className="h-4 w-4" aria-hidden="true" />
                    )}
                    {item.id === 'repos' && (
                      <FolderGit2 className="h-4 w-4" aria-hidden="true" />
                    )}
                    {item.label}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <main className="flex-1 overflow-y-auto p-6">
          {activeNav === 'mission-control' && (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold text-slate-100">
                Mission Control
              </h2>
              {sessionList.length === 0 ? (
                <p className="text-sm text-slate-400">
                  No active sessions yet.
                </p>
              ) : (
                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {sessionList.map((session) => (
                    <SessionCard key={session.id} session={session} />
                  ))}
                </div>
              )}
            </div>
          )}

          {activeNav === 'review-inbox' && (
            <div className="space-y-2">
              <h2 className="text-lg font-semibold text-slate-100">
                Review Inbox
              </h2>
              <p className="text-sm text-slate-400">
                Select a session with dirty files to review changes.
              </p>
            </div>
          )}

          {activeNav === 'repos' && <ReposWorktreesView />}
        </main>
      </div>

      <InspectorDrawer {...inspectorProps} />
    </div>
  );
}
