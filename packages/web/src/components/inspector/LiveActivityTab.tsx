import { type ApprovalRequest, type ApprovalStatus } from '@agy-deck/shared';
import { Activity, MessageSquare, ShieldAlert } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  type SessionActivityEntry,
  type TimelineFilter,
  buildSessionTimeline,
} from '../../lib/activity-feed.js';
import { formatToolInputSummary } from '../../lib/tool-input.js';
import { StatusBadge } from '../common/StatusBadge.js';

/** Props for the Live Activity tab panel. */
export interface LiveActivityTabProps {
  readonly sessionId: string;
  readonly activities: readonly SessionActivityEntry[];
  readonly approvals: readonly ApprovalRequest[];
}

const APPROVAL_STYLES: Record<ApprovalStatus, string> = {
  pending: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
  approved: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
  rejected: 'bg-rose-500/15 text-rose-300 border-rose-500/40',
  timeout: 'bg-slate-500/15 text-slate-300 border-slate-500/40',
};

const FILTER_OPTIONS: ReadonlyArray<{
  readonly value: TimelineFilter;
  readonly label: string;
}> = [
  { value: 'all', label: 'All' },
  { value: 'status', label: 'Status' },
  { value: 'approvals', label: 'Approvals' },
];

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/**
 * Displays a filterable chronological feed of session status updates,
 * sent quick replies, and approval request history.
 */
export function LiveActivityTab({
  sessionId,
  activities,
  approvals,
}: LiveActivityTabProps) {
  const [filter, setFilter] = useState<TimelineFilter>('all');

  const sessionApprovals = useMemo(
    () => approvals.filter((approval) => approval.sessionId === sessionId),
    [approvals, sessionId],
  );

  const timeline = useMemo(
    () => buildSessionTimeline(activities, sessionApprovals, filter),
    [activities, sessionApprovals, filter],
  );

  return (
    <div className="flex h-full flex-col gap-4">
      <div
        className="flex items-center gap-2"
        role="group"
        aria-label="Filter activity feed"
      >
        {FILTER_OPTIONS.map((option) => {
          const isActive = filter === option.value;
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={isActive}
              onClick={() => {
                setFilter(option.value);
              }}
              className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
                isActive
                  ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
                  : 'border-slate-700 bg-slate-800/60 text-slate-400 hover:text-slate-200'
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>

      {timeline.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-800 bg-slate-900/40 p-6 text-center text-sm text-slate-400">
          No activity recorded for this filter yet.
        </div>
      ) : (
        <ul className="space-y-3" data-testid="activity-timeline">
          {timeline.map((item) => {
            if (item.kind === 'status') {
              return (
                <li
                  key={item.id}
                  className="rounded-lg border border-slate-800 bg-slate-900/60 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Activity
                        className="h-3.5 w-3.5 text-slate-400"
                        aria-hidden="true"
                      />
                      <StatusBadge status={item.status} />
                    </div>
                    <time className="font-mono text-xs text-slate-500">
                      {formatTime(item.timestamp)}
                    </time>
                  </div>
                  <p className="mt-2 text-sm text-slate-200">{item.message}</p>
                </li>
              );
            }

            if (item.kind === 'reply') {
              return (
                <li
                  key={item.id}
                  className="rounded-lg border border-sky-900/60 bg-sky-950/25 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-300">
                      <MessageSquare className="h-3.5 w-3.5" />
                      Quick Reply Sent
                    </span>
                    <time className="font-mono text-xs text-slate-500">
                      {formatTime(item.timestamp)}
                    </time>
                  </div>
                  <p className="mt-2 whitespace-pre-wrap text-sm text-slate-200">
                    {item.message}
                  </p>
                </li>
              );
            }

            const { approval } = item;
            return (
              <li
                key={item.id}
                className="rounded-lg border border-slate-800 bg-slate-900/80 p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ShieldAlert
                      className="h-3.5 w-3.5 text-amber-400"
                      aria-hidden="true"
                    />
                    <span className="font-mono text-xs font-semibold text-slate-100">
                      {approval.toolName}
                    </span>
                    <span
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium capitalize ${APPROVAL_STYLES[approval.status]}`}
                    >
                      {approval.status}
                    </span>
                  </div>
                  <time className="font-mono text-xs text-slate-500">
                    {formatTime(approval.createdAt)}
                  </time>
                </div>

                <pre className="mt-2 overflow-x-auto rounded bg-slate-950/80 p-2 font-mono text-xs text-slate-300">
                  {formatToolInputSummary(approval.toolInput)}
                </pre>

                {approval.reason !== undefined &&
                  approval.reason.trim().length > 0 && (
                    <p className="mt-2 text-xs text-rose-300">
                      Reason: {approval.reason}
                    </p>
                  )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
