/**
 * The base a bound start takes when it runs: the item's landing branch, which outranks the
 * trigger file's static `baseOverride` (the same for every item the file starts).
 */
import { resolveItemLanding } from '@archon/workflows/item-landing';
import type { PreparedWorkflowLaunch } from '@archon/workflows/schemas/resource-start';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { Codebase } from '../schemas/codebase';
import type { WorkflowHost } from './host-store';
import { prepareLaunchBase, remoteReadEnv } from './launch-base';

type Lane = PreparedWorkflowLaunch['execution']['isolation'];

/**
 * The prepared lane with the base the run takes.
 *
 * Preparation records the landing branch it read from the remote (`landing` on a worktree
 * lane). When the item still records that branch, the start takes it without reading the
 * remote again. Otherwise the branch is resolved as preparation resolves it, as the run's
 * own user. That covers a launch prepared with no record (an older binary, or a branch it
 * could not read) and an item whose branch changed while the start waited in the queue.
 * The second case is then refused by `definitionsStartCommit` rather than run on
 * definitions read from another branch. A missing branch, or an in-place start on an item
 * that has one, refuses the start here.
 */
export async function landingLane(
  host: WorkflowHost,
  codebase: Codebase,
  run: Pick<WorkflowRun, 'item_id' | 'user_id'>,
  prepared: Lane
): Promise<{ lane: Lane; baseOverride?: string }> {
  let landing: string | undefined;
  if (run.item_id) {
    const item = await host.deps.store.getItem(run.item_id);
    if (!item) throw new Error(`The run's item '${run.item_id}' is missing from the store.`);
    const recorded = prepared.kind === 'worktree' ? prepared.landing : undefined;
    if (
      recorded !== undefined &&
      (await resolveItemLanding(host.deps.store, item))?.branch === recorded
    )
      landing = recorded;
    else
      landing = (
        await prepareLaunchBase(host.deps.store, codebase, {
          item,
          // A hand-off lane is a worktree lane, so only a true in-place start is refused.
          inPlace: prepared.kind === 'in-place',
          remoteEnv: () => remoteReadEnv(host.deps, codebase, run.user_id ?? undefined),
        })
      )?.branch;
  }
  if (prepared.kind !== 'worktree') return { lane: prepared };
  const baseOverride = landing ?? prepared.baseOverride;
  return baseOverride ? { lane: { ...prepared, baseOverride }, baseOverride } : { lane: prepared };
}

/** A worktree lane with the landing branch preparation read, which `landingLane` takes. */
export function withRecordedLanding(lane: Lane, landing: string | undefined): Lane {
  return lane.kind === 'worktree' && landing !== undefined ? { ...lane, landing } : lane;
}
