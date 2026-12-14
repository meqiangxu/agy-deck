import {
  type ContextUsageLevel,
  clampContextUsagePct,
  getContextUsageLevel,
} from './mission-control-utils.js';

export interface ContextUsageBarProps {
  contextUsagePct: number;
  tokenCount?: number;
}

const LEVEL_BAR_CLASSES: Record<ContextUsageLevel, string> = {
  normal: 'bg-emerald-500',
  warning: 'bg-amber-400',
  critical: 'bg-red-500',
};

const LEVEL_TEXT_CLASSES: Record<ContextUsageLevel, string> = {
  normal: 'text-slate-300',
  warning: 'text-amber-300',
  critical: 'text-red-400 font-semibold',
};

/** Displays a color-coded context window usage progress bar. */
export function ContextUsageBar({
  contextUsagePct,
  tokenCount,
}: ContextUsageBarProps) {
  const level = getContextUsageLevel(contextUsagePct);
  const clampedPct = clampContextUsagePct(contextUsagePct);

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="text-slate-400">Context</span>
        <span className={LEVEL_TEXT_CLASSES[level]}>
          {clampedPct}%
          {tokenCount !== undefined
            ? ` · ${tokenCount.toLocaleString()} tok`
            : ''}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label="Context usage"
        aria-valuenow={clampedPct}
        aria-valuemin={0}
        aria-valuemax={100}
        data-level={level}
        className="h-2 w-full overflow-hidden rounded-full bg-slate-800"
      >
        <div
          className={`h-full transition-all ${LEVEL_BAR_CLASSES[level]}`}
          style={{ width: `${String(clampedPct)}%` }}
        />
      </div>
    </div>
  );
}
