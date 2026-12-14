import { type SessionStatus } from '@agy-deck/shared';

const STATUS_BADGE_STYLES: Record<SessionStatus, string> = {
  running: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
  blocked: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
  idle: 'bg-slate-500/15 text-slate-300 border-slate-500/40',
  done: 'bg-sky-500/15 text-sky-300 border-sky-500/40',
  error: 'bg-rose-500/15 text-rose-300 border-rose-500/40',
  archived: 'bg-zinc-600/20 text-zinc-400 border-zinc-600/40',
};

const STATUS_LABELS: Record<SessionStatus, string> = {
  running: 'Running',
  blocked: 'Blocked',
  idle: 'Idle',
  done: 'Done',
  error: 'Error',
  archived: 'Archived',
};

/** Props for the session status pill badge. */
export interface StatusBadgeProps {
  readonly status: SessionStatus;
  readonly className?: string;
}

/** Displays a color-coded status badge for a session. */
export function StatusBadge({ status, className = '' }: StatusBadgeProps) {
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${STATUS_BADGE_STYLES[status]} ${className}`.trim()}
    >
      {STATUS_LABELS[status]}
    </span>
  );
}
