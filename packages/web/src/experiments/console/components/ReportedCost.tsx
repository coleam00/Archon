import type { ReactElement } from 'react';
import type { RunCost } from '../primitives/run';
import { formatCost } from '../lib/format';

const WORDING: Record<RunCost['certainty'], { caveat: string; title: string }> = {
  complete: { caveat: '', title: 'Reported agent cost' },
  may_be_partial: { caveat: ' (may be partial)', title: 'Reported agent cost; may be partial' },
  not_final: {
    caveat: ' (not final)',
    title: 'Agent cost recorded so far; the run has not ended, and a step may be missing',
  },
};

/** A run's cost and how sure it is, worded the same wherever a run is shown. Nothing when unknown. */
export function ReportedCost({
  cost,
  className,
}: {
  cost: RunCost | null;
  className?: string;
}): ReactElement | null {
  if (cost === null) return null;
  const { caveat, title } = WORDING[cost.certainty];
  return (
    <span className={className} title={title}>
      {`Reported cost ${formatCost(cost.usd)}${caveat}`}
    </span>
  );
}
