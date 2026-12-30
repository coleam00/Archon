import type { ReactElement } from 'react';
import type { Run } from '../primitives/run';
import { ownerObservationHint } from '../lib/run-status';
import { useQuietSubRuns } from '../lib/use-quiet-sub-runs';
import { TextLines } from './AttentionEntryList';

/**
 * The line that says why a running run is not shown as live; nothing while it is. For a sub-run
 * whose process on another machine went quiet, what Needs you says of it: where it ran and what
 * to do.
 */
export function OwnerObservationHint({
  run,
  className,
}: {
  run: Run;
  className: string;
}): ReactElement | null {
  const quiet = useQuietSubRuns().get(run.id);
  const hint = ownerObservationHint(run);
  if (quiet !== undefined && run.status === 'running')
    return (
      <div data-quiet-sub-run className={className}>
        <TextLines lines={quiet} />
      </div>
    );
  if (hint === null) return null;
  const tone = run.ownerObservation === 'unreachable' ? 'text-warning' : 'text-text-secondary';
  return <p className={`${className} text-console-12 ${tone}`}>{hint}</p>;
}
