import { type SessionState } from '@agy-deck/shared';

export interface ErrorSessionCardProps {
  session: SessionState;
  isArchiving: boolean;
  error?: string;
  onInspect: (sessionId: string) => void;
  onArchive: (sessionId: string) => void;
}

/** Compact high-urgency card for sessions in the error state. */
export function ErrorSessionCard({
  session,
  isArchiving,
  error,
  onInspect,
  onArchive,
}: ErrorSessionCardProps) {
  const title = session.title.trim() || session.id;
  const detail = session.currentAction.trim() || 'Session encountered an error';

  return (
    <article
      data-testid={`error-session-card-${session.id}`}
      className="rounded-lg border border-red-500/60 bg-red-950/30 p-3.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded bg-red-500/20 px-2 py-0.5 text-xs font-semibold text-red-300">
              Error
            </span>
            <span className="truncate text-sm font-semibold text-slate-100">
              {title}
            </span>
            {session.branch ? (
              <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[11px] text-slate-300">
                {session.branch}
              </span>
            ) : null}
          </div>
          <p className="truncate font-mono text-xs text-slate-400">
            {session.cwd}
          </p>
          <p className="text-xs text-red-200">{detail}</p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              onInspect(session.id);
            }}
            className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            Inspect
          </button>
          <button
            type="button"
            disabled={isArchiving}
            onClick={() => {
              onArchive(session.id);
            }}
            className="rounded-md border border-red-500/50 bg-red-950/60 px-2.5 py-1.5 text-xs font-medium text-red-200 hover:bg-red-900/60 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Archive
          </button>
        </div>
      </div>

      {error ? (
        <p role="alert" className="mt-2 text-xs text-red-300">
          {error}
        </p>
      ) : null}
    </article>
  );
}
