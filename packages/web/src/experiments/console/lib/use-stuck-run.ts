/**
 * What Needs you says about a run nothing moves (`StuckRun`), for any surface that shows the
 * run: its page, its card and its row. The rail keeps the list on every page, so this costs no
 * request of its own.
 */
import type { Run, StuckRun } from '../primitives/run';
import * as skill from '../skills';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';

/**
 * The run's `StuckRun`, or undefined. While the list's last read failed, the surface says what
 * the run's own row says: the list kept from before can name a run that has since moved on,
 * and would hide the question it now asks.
 */
export function useStuckRun(run: Pick<Run, 'id' | 'status'> | undefined): StuckRun | undefined {
  const { data, error } = useEntity<skill.RunsAttention>(K.railAttention, () =>
    skill.listRunsNeedingAttention()
  );
  if (run === undefined || error !== undefined) return undefined;
  if (run.status !== 'running' && run.status !== 'paused') return undefined;
  return data?.stuck.find(candidate => candidate.runId === run.id);
}
