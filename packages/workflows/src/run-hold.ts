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
 * Hold `run` for what a stop left `unconfirmed`, one line per process tree, and for each sub-run
 * of it that is held: a sub-run works on the slots its parent was admitted to, so what it left
 * keeps those too. Nothing when everything was confirmed gone. Every end of a run calls it before its terminal write, so no
 * admission sees the run ended and unheld while its commands may still write its checkout.
 */
export async function holdUnconfirmed(
  store: Pick<IWorkflowStore, 'setRunHold' | 'listHolds' | 'getRunAncestry'>,
  run: Pick<WorkflowRun, 'id' | 'working_path'>,
  unconfirmed: readonly string[]
): Promise<Hold | undefined> {
  const lines = [...unconfirmed, ...(await heldSubruns(store, run.id))];
  if (lines.length === 0) return undefined;
  const hold = await store.setRunHold(run.id, runHoldReason(run.id, run.working_path, lines));
  forgetRunTrees(run.id);
  return hold;
}

async function heldRunIds(store: Pick<IWorkflowStore, 'listHolds'>): Promise<string[]> {
  return (await store.listHolds()).holds.flatMap(({ target }) =>
    target.scope === 'run' ? [target.runId] : []
  );
}

async function heldSubruns(
  store: Pick<IWorkflowStore, 'listHolds' | 'getRunAncestry'>,
  runId: string
): Promise<string[]> {
  const candidates = (await heldRunIds(store)).filter(id => id !== runId);
  const ancestries = await Promise.all(candidates.map(id => store.getRunAncestry(id)));
  const lines: string[] = [];
  for (let i = 0; i < candidates.length; i++) {
    if (ancestries[i].some(ancestor => ancestor.id === runId))
      lines.push(`sub-run ${candidates[i]}, which has its own hold`);
  }
  return lines;
}

/**
 * Whether a run hold names the run or one it is a sub-run of. A sub-run's nodes can run in its
 * parent's process, so what the stop of that process left may be the sub-run's.
 */
export async function isRunHeld(
  store: Pick<IWorkflowStore, 'listHolds' | 'getRunAncestry'>,
  runId: string
): Promise<boolean> {
  const held = new Set(await heldRunIds(store));
  if (held.size === 0) return false;
  return held.has(runId) || (await store.getRunAncestry(runId)).some(({ id }) => held.has(id));
}
