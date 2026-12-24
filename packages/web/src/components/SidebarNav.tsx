import {
  FolderGit2,
  Inbox,
  LayoutDashboard,
  type LucideIcon,
} from 'lucide-react';
import {
  type DashboardView,
  useDashboardStore,
} from '../store/dashboard-store.js';
import { selectReviewSessionCount } from '../store/selectors.js';

interface NavItem {
  id: DashboardView;
  label: string;
  icon: LucideIcon;
}

const NAV_ITEMS: NavItem[] = [
  {
    id: 'mission-control',
    label: 'Mission Control',
    icon: LayoutDashboard,
  },
  {
    id: 'review-inbox',
    label: 'Review Inbox',
    icon: Inbox,
  },
  {
    id: 'repos-worktrees',
    label: 'Repos & Worktrees',
    icon: FolderGit2,
  },
];

/** Left navigation rail switching between primary dashboard views. */
export function SidebarNav() {
  const activeView = useDashboardStore((state) => state.activeView);
  const setActiveView = useDashboardStore((state) => state.setActiveView);
  const reviewCount = useDashboardStore((state) =>
    selectReviewSessionCount(state.sessions),
  );

  return (
    <nav
      aria-label="Primary navigation"
      className="agy-chrome flex w-56 shrink-0 flex-col border-r border-[var(--color-border-primary,#27272a)] bg-[var(--color-background-primary,#09090b)]/70 p-3"
    >
      <div className="mb-2 px-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--color-text-secondary,#71717a)]">
        Workspace
      </div>
      <ul className="flex flex-col gap-1">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeView === item.id;
          return (
            <li key={item.id}>
              <button
                type="button"
                aria-current={isActive ? 'page' : undefined}
                onClick={() => {
                  setActiveView(item.id);
                }}
                className={`flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left text-sm font-medium transition ${
                  isActive
                    ? 'bg-zinc-800 text-zinc-100'
                    : 'text-[var(--agy-text-secondary)] hover:bg-zinc-900 hover:text-zinc-200'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{item.label}</span>
                </span>
                {item.id === 'review-inbox' && reviewCount > 0 && (
                  <span className="rounded-full bg-sky-500/20 px-2 py-0.5 font-mono text-xs text-sky-300">
                    {reviewCount}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
