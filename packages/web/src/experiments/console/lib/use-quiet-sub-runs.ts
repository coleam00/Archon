/**
 * What Needs you says about each sub-run whose process, on another machine, was not seen for a
 * while (`owner_elsewhere`), for the pages of that sub-run and of the run that waits for it. The
 * rail keeps the list on every page, so this costs no request of its own.
 */
import type { RunsAttention } from '../primitives/run';
import * as skill from '../skills';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';

/** The server's text for each such sub-run, by run id; none while the list's last read failed. */
export function useQuietSubRuns(): ReadonlyMap<string, readonly string[]> {
  const { data, error } = useEntity<RunsAttention>(K.railAttention, () =>
    skill.listRunsNeedingAttention()
  );
  const entries = error === undefined ? (data?.entries ?? []) : [];
  return new Map(
    entries.flatMap(entry =>
      entry.kind === 'owner_elsewhere' && entry.run !== undefined
        ? [[entry.run.id, entry.lines] as const]
        : []
    )
  );
}
