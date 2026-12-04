import type { ReactElement } from 'react';
import { SegmentedControl } from '../factory/ui/SegmentedControl';
import { RUNS_VIEWS, type RunsView } from './RunsFeed';

const VIEW_LABEL: Record<RunsView, string> = { cards: 'Cards', rows: 'Rows' };

/** The one switch that expands every active run, in either view; there is none per run. */
function DetailsSwitch({
  on,
  onChange,
}: {
  on: boolean;
  onChange: (on: boolean) => void;
}): ReactElement {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => {
        onChange(!on);
      }}
      className={`inline-flex shrink-0 items-center gap-2 rounded-lg border bg-surface-inset px-2.5 py-1 text-console-11 transition-colors hover:bg-surface-hover hover:text-text-primary ${
        on ? 'text-text-primary' : 'text-text-secondary'
      }`}
      // Inline because the console scope's wildcard border-color rule repaints Tailwind
      // border utilities (see theme.css).
      style={{ borderColor: 'var(--border)' }}
    >
      <span
        aria-hidden
        className={`relative h-3.5 w-6 rounded-full transition-colors ${
          on ? 'bg-accent-bright' : 'bg-surface-elevated'
        }`}
      >
        <span
          className={`absolute left-0.5 top-0.5 h-2.5 w-2.5 rounded-full transition-transform ${
            on ? 'translate-x-2.5 bg-white' : 'bg-text-secondary'
          }`}
        />
      </span>
      Show details
    </button>
  );
}

/**
 * The Cards | Rows toggle and the "Show details" switch for a `RunsFeed`. Controlled: the
 * Runs page keeps both choices as browser preferences, the preview page in local state.
 */
export function RunsViewControls({
  view,
  onViewChange,
  expanded,
  onExpandedChange,
}: {
  view: RunsView;
  onViewChange: (view: RunsView) => void;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
}): ReactElement {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <SegmentedControl
        label="Runs view"
        active={view}
        segments={RUNS_VIEWS.map(key => ({
          key,
          label: VIEW_LABEL[key],
          onSelect: () => {
            onViewChange(key);
          },
        }))}
      />
      <DetailsSwitch on={expanded} onChange={onExpandedChange} />
    </div>
  );
}
