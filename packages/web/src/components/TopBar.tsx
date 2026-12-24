import { FlaskConical, Plus, Wifi, WifiOff } from 'lucide-react';
import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { getDashboardTransport } from '../transport/registry.js';
import {
  type ConnectionStatus,
  useDashboardStore,
} from '../store/dashboard-store.js';
import { selectDashboardCounts } from '../store/selectors.js';

/** Props for {@link TopBar}. */
export interface TopBarProps {
  showDevTools?: boolean;
}

const STATUS_META: Record<
  ConnectionStatus,
  { label: string; dotClass: string; badgeClass: string }
> = {
  connected: {
    label: 'Connected',
    dotClass: 'bg-emerald-400',
    badgeClass: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  },
  connecting: {
    label: 'Connecting',
    dotClass: 'bg-amber-400 animate-pulse',
    badgeClass: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
  },
  disconnected: {
    label: 'Disconnected',
    dotClass: 'bg-rose-400',
    badgeClass: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
  },
};

/** Global top status bar with live counts, WS status, and quick actions. */
export function TopBar({ showDevTools = import.meta.env.DEV }: TopBarProps) {
  const counts = useDashboardStore(
    useShallow((state) => selectDashboardCounts(state.sessions)),
  );
  const connectionStatus = useDashboardStore((state) => state.connectionStatus);
  const setLastError = useDashboardStore((state) => state.setLastError);
  const setNewSessionModalOpen = useDashboardStore(
    (state) => state.setNewSessionModalOpen,
  );

  const [isSeeding, setIsSeeding] = useState(false);

  const statusMeta = STATUS_META[connectionStatus];

  const handleSeedMock = async (): Promise<void> => {
    setIsSeeding(true);
    setLastError(null);
    try {
      await getDashboardTransport().seedMockData();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to seed mock data';
      setLastError(message);
    } finally {
      setIsSeeding(false);
    }
  };

  return (
    <header className="agy-chrome flex h-14 shrink-0 items-center justify-between border-b border-[var(--color-border-primary,#27272a)] bg-[var(--color-background-primary,#09090b)] px-4">
      <div className="flex items-center gap-4">
        <div className="flex items-center gap-2">
          <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-indigo-500/20 text-xs font-bold text-indigo-300 ring-1 ring-indigo-500/40">
            AG
          </span>
          <span className="text-sm font-semibold tracking-tight text-[var(--agy-text-primary)]">
            agy-deck
          </span>
        </div>

        <div
          className="hidden items-center gap-2 sm:flex"
          aria-label="Session counts"
        >
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
            <span>Running</span>
            <span className="font-mono font-semibold">{counts.running}</span>
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-300">
            <span>Blocked</span>
            <span className="font-mono font-semibold">{counts.blocked}</span>
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-0.5 text-xs font-medium text-sky-300">
            <span>Review</span>
            <span className="font-mono font-semibold">{counts.review}</span>
          </span>
        </div>
      </div>

      <div className="flex items-center gap-2.5">
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${statusMeta.badgeClass}`}
          data-testid="ws-status"
        >
          {connectionStatus === 'disconnected' ? (
            <WifiOff className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <Wifi className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span className={`h-1.5 w-1.5 rounded-full ${statusMeta.dotClass}`} />
          <span>{statusMeta.label}</span>
        </span>

        {showDevTools && (
          <button
            type="button"
            disabled={isSeeding}
            onClick={() => {
              void handleSeedMock();
            }}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <FlaskConical className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{isSeeding ? 'Seeding...' : 'Seed Mock Data'}</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => {
            setNewSessionModalOpen(true);
          }}
          className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>+ New Session</span>
        </button>
      </div>
    </header>
  );
}
