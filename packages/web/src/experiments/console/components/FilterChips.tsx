import type { ReactElement } from 'react';
import type { RunStatus } from '../lib/run-status';
import type { RunCounts } from '../skills/runs';

export type Filter = 'all' | RunStatus;

interface FilterChipsProps {
  value: Filter;
  onChange: (next: Filter) => void;
  /** Undefined until the runs feed returns its first counts; each tab shows a dash until then. */
  counts: RunCounts | undefined;
}

// Order reflects the typical user journey: what's happening now (running),
// what needs me (paused), what's broken (failed), then the retrospective
// buckets (completed, cancelled, all) at the end. Every status has a tab, so the
// tab counts add up to All.
const ORDER: readonly { filter: Filter; label: string }[] = [
  { filter: 'running', label: 'Running' },
  { filter: 'paused', label: 'Paused' },
  { filter: 'failed', label: 'Failed' },
  { filter: 'completed', label: 'Completed' },
  { filter: 'cancelled', label: 'Cancelled' },
  { filter: 'all', label: 'All' },
];

/** The tabs in display order; the runs page binds its number keys to the same order. */
export const FILTER_ORDER: readonly Filter[] = ORDER.map(tab => tab.filter);

/**
 * How many runs a tab holds. A `pending` run is shown as running (see `toRun`), so
 * the Running tab counts both.
 */
export function filterCount(counts: RunCounts, filter: Filter): number {
  return filter === 'running' ? counts.running + counts.pending : counts[filter];
}

export function FilterChips({ value, onChange, counts }: FilterChipsProps): ReactElement {
  return (
    <div className="flex items-center gap-1.5">
      {ORDER.map(({ filter, label }) => {
        const active = value === filter;
        const n = counts === undefined ? '—' : filterCount(counts, filter);
        return (
          <button
            key={filter}
            type="button"
            onClick={() => {
              onChange(filter);
            }}
            className={`relative mr-5 inline-flex items-center gap-2 px-1 pb-3.25 pt-2 font-mono text-console-11 font-semibold uppercase tracking-widest transition-colors ${
              active ? 'text-text-primary' : 'text-text-tertiary hover:text-text-secondary'
            }`}
            aria-pressed={active}
            // The focus ring is drawn inside the tab: the tabs sit in a box that
            // scrolls sideways, which clips a ring drawn outside it. Inline because
            // the console scope's focus rule outranks an offset utility (see theme.css).
            style={{ outlineOffset: '-2px' }}
          >
            {label}
            <span
              className={`min-w-5 rounded-full border px-1.75 py-px text-center font-mono text-console-11 font-bold tabular-nums ${
                active
                  ? 'border-transparent bg-accent-bright/20 text-text-primary'
                  : 'bg-surface-elevated text-text-secondary'
              }`}
              // Inline because the console scope's wildcard border-color rule
              // repaints Tailwind border utilities (see theme.css).
              style={{ borderColor: active ? 'transparent' : 'var(--border)' }}
            >
              {n}
            </span>
            {active ? (
              <span
                aria-hidden
                className="brand-bar pointer-events-none absolute inset-x-0 -bottom-px h-0.5 rounded-full"
              />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
