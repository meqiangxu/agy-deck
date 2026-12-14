import { X } from 'lucide-react';
import { useEffect } from 'react';
import { useDashboardStore } from '../store/dashboard-store.js';

/** Placeholder modal for launching a new agy session (implemented in #13). */
export function NewSessionModal() {
  const isOpen = useDashboardStore((state) => state.isNewSessionModalOpen);
  const setNewSessionModalOpen = useDashboardStore(
    (state) => state.setNewSessionModalOpen,
  );

  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setNewSessionModalOpen(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, setNewSessionModalOpen]);

  if (!isOpen) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        aria-hidden="true"
        onClick={() => {
          setNewSessionModalOpen(false);
        }}
        className="fixed inset-0 bg-black/60 backdrop-blur-[1px]"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-session-modal-title"
        className="relative z-10 w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-950 p-6 shadow-2xl"
      >
        <div className="flex items-start justify-between">
          <h2
            id="new-session-modal-title"
            className="text-base font-semibold text-zinc-100"
          >
            New Session
          </h2>
          <button
            type="button"
            aria-label="Close new session modal"
            onClick={() => {
              setNewSessionModalOpen(false);
            }}
            className="rounded-md p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <p className="mt-3 text-sm text-zinc-400">
          Interactive session creation (repository, worktree, and initial
          prompt) will be wired to the daemon launcher in a follow-up update.
        </p>

        <div className="mt-6 flex justify-end">
          <button
            type="button"
            onClick={() => {
              setNewSessionModalOpen(false);
            }}
            className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
