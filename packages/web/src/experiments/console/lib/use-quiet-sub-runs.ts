/**
 * What Needs you says about each sub-run whose process, on another machine, was not seen for a
 * while (`owner_elsewhere`), for every surface that shows that sub-run or the run that waits for
 * it. The rail keeps the list on every page, so this costs no request of its own.
 */
import { useCallback, useMemo } from 'react';
import type { Run } from '../primitives/run';
import { useInstallAttention } from './pending-input';

/** The server's text for each such sub-run, by run id; none while the list's last read failed. */
export function useQuietSubRuns(): ReadonlyMap<string, readonly string[]> {
  const { data, error } = useInstallAttention();
  const entries = error === undefined ? data?.entries : undefined;
  return useMemo(
    () =>
      new Map(
        (entries ?? []).flatMap(entry =>
          entry.kind === 'owner_elsewhere' && entry.run !== undefined
            ? [[entry.run.id, entry.lines] as const]
            : []
        )
      ),
    [entries]
  );
}

/**
 * Adds to a run what the list says of its quiet process (`Run.quietElsewhere`). Each place that
 * reads runs to show active ones passes them through this, so all below it agree with the list.
 */
export function useWithQuietElsewhere(): (run: Run) => Run {
  const quiet = useQuietSubRuns();
  return useCallback(
    run => {
      const quietElsewhere = run.status === 'running' ? quiet.get(run.id) : undefined;
      return quietElsewhere === undefined ? run : { ...run, quietElsewhere };
    },
    [quiet]
  );
}
