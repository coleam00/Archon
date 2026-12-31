import type { ReactElement } from 'react';
import { RUNS_PAGE } from '../skills/runs';

interface RunsPagerProps {
  /** What the pages hold, for a screen reader; the Running tab has two pagers. */
  label: string;
  offset: number;
  total: number;
  onMove: (offset: number) => void;
}

/** The offset of the last page of `total` runs. */
export const lastPage = (total: number): number =>
  Math.floor(Math.max(0, total - 1) / RUNS_PAGE) * RUNS_PAGE;

/** Which of the runs a list shows, with the way to newer and older ones; nothing for one page. */
export function RunsPager({ label, offset, total, onMove }: RunsPagerProps): ReactElement | null {
  if (total <= RUNS_PAGE) return null;
  const button =
    'rounded border border-border px-2.5 py-1 text-text-secondary transition-colors enabled:hover:border-border-bright enabled:hover:text-text-primary disabled:opacity-40';
  return (
    <nav
      aria-label={label}
      className="mt-3 flex items-center gap-2 font-mono text-console-11 text-text-tertiary"
    >
      <span className="mr-1 tabular-nums">
        {offset + 1}–{Math.min(offset + RUNS_PAGE, total)} of {total}
      </span>
      <button
        type="button"
        className={button}
        disabled={offset === 0}
        onClick={() => {
          onMove(offset - RUNS_PAGE);
        }}
      >
        Newer
      </button>
      <button
        type="button"
        className={button}
        disabled={offset >= lastPage(total)}
        onClick={() => {
          onMove(offset + RUNS_PAGE);
        }}
      >
        Older
      </button>
    </nav>
  );
}
