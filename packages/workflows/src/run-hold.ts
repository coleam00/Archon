/**
 * The engine's run hold (`schemas/hold.ts`) as whoever ends a run uses it: set it when the
 * run's host process trees were not confirmed gone, and ask it before anything of the run that
 * a survivor may still write is released.
 */
import { runHoldReason, type Hold } from './schemas/hold';
import { forgetRunTrees } from './run-trees';
import type { WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';

/**
 * Hold `run` for what a stop left `unconfirmed`, one line per process tree; nothing when
 * everything was confirmed gone. Every end of a run calls it before its terminal write, so no
 * admission sees the run ended and unheld while its commands may still write its checkout.
 */
export async function holdUnconfirmed(
  store: Pick<IWorkflowStore, 'setRunHold'>,
  run: Pick<WorkflowRun, 'id' | 'working_path'>,
  unconfirmed: readonly string[]
): Promise<Hold | undefined> {
  if (unconfirmed.length === 0) return undefined;
  const hold = await store.setRunHold(run.id, runHoldReason(run.id, run.working_path, unconfirmed));
  forgetRunTrees(run.id);
  return hold;
}

/**
 * Whether a run hold names the run or one it is a sub-run of. A sub-run's nodes can run in its
 * parent's process, so what the stop of that process left may be the sub-run's.
 */
export async function isRunHeld(
  store: Pick<IWorkflowStore, 'listHolds' | 'getRunAncestry'>,
  runId: string
): Promise<boolean> {
  const held = new Set(
    (await store.listHolds()).holds.flatMap(({ target }) =>
      target.scope === 'run' ? [target.runId] : []
    )
  );
  if (held.size === 0) return false;
  return held.has(runId) || (await store.getRunAncestry(runId)).some(({ id }) => held.has(id));
}
