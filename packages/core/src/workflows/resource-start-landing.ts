/**
 * The base a bound start takes when it runs: the item's landing branch, which outranks the
 * trigger file's static `baseOverride` (the same for every item the file starts). An
 * operator's explicit base (`runStart`'s `base`) names this one start's base, so it outranks
 * the landing branch (`operatorBase`).
 */
import {
  OPERATOR_START_BINDING_ID,
  readResourceStartOrigin,
  type PreparedWorkflowLaunch,
  type ResourceStartBindingIntent,
} from '@archon/workflows/schemas/resource-start';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { Codebase } from '../schemas/codebase';
import type { WorkflowHost } from './host-store';
import { prepareLaunchBase, remoteReadEnv } from './launch-base';

type Lane = PreparedWorkflowLaunch['execution']['isolation'];

/**
 * The base an operator named for this start, which outranks the item's landing branch. Only
 * an operator start's: a binding's `baseOverride` is the trigger file's static base and a
 * restart's is the base its run read, so for those the landing branch still wins.
 */
export function operatorBase(
  bindingId: string | undefined,
  lane: Lane | ResourceStartBindingIntent['launch']['isolation']
): string | undefined {
  if (bindingId !== OPERATOR_START_BINDING_ID || lane.kind !== 'worktree') return undefined;
  return lane.baseOverride;
}

/**
 * The prepared lane with the base the run takes.
 *
 * Preparation records the landing branch it read from the remote (`landing` on a worktree
 * lane). When the item still records that branch, the start takes it without reading the
 * remote again. Otherwise the branch is resolved as preparation resolves it, as the run's
 * own user. That covers a launch prepared with no record (an older binary, or a branch it
 * could not read) and an item whose branch changed while the start waited in the queue.
 * The second case is then refused by `definitionsStartCommit` rather than run on
 * definitions read from another branch. A missing branch, or an in-place or container start
 * on an item that has one, refuses the start here.
 */
export async function landingLane(
  host: WorkflowHost,
  codebase: Codebase,
  run: Pick<WorkflowRun, 'item_id' | 'user_id' | 'metadata'>,
  prepared: Lane
): Promise<{ lane: Lane; baseOverride?: string }> {
  const explicit = operatorBase(readResourceStartOrigin(run.metadata)?.bindingId, prepared);
  if (explicit) return { lane: prepared, baseOverride: explicit };
  let landing: string | undefined;
  if (run.item_id) {
    const item = await host.deps.store.getItem(run.item_id);
    if (!item) throw new Error(`The run's item '${run.item_id}' is missing from the store.`);
    const base = await prepareLaunchBase(host.deps.store, codebase, {
      item,
      // A hand-off lane is a worktree lane, so only an in-place or container start is refused.
      inPlace: prepared.kind !== 'worktree',
      checkedLanding: prepared.landing,
      remoteEnv: () => remoteReadEnv(host.deps, codebase, run.user_id ?? undefined),
    });
    landing = base?.branch;
  }
  if (prepared.kind !== 'worktree') return { lane: prepared };
  const baseOverride = landing ?? prepared.baseOverride;
  return baseOverride ? { lane: { ...prepared, baseOverride }, baseOverride } : { lane: prepared };
}

/** A worktree lane with the landing branch preparation read, which `landingLane` takes. */
export function withRecordedLanding(lane: Lane, landing: string | undefined): Lane {
  return lane.kind === 'worktree' && landing !== undefined ? { ...lane, landing } : lane;
}
