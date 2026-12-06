/**
 * The checkouts and items runs hold, as admission reads them: the keys a run's launch and
 * working path lock, who holds each, and who holds a start's checkout or item.
 */
import { itemHolder } from './item-hold';
import { queuedResume } from './schemas/pause-cause';
import { readAdmissionCheckoutGuard, type PreparedWorkflowLaunch } from './schemas/resource-start';
import type { WorkflowRun } from './schemas/workflow-run';
import type { QueuedStart, ResourceSlotOccupancy } from './resource-start-store';

const checkoutPath = (path: string): string => JSON.stringify(['path', path]);
const checkoutBranch = (codebaseId: string, branch: string): string =>
  JSON.stringify(['branch', codebaseId, branch]);

/**
 * The checkout a launch locks, when admission can know it before execution starts: the
 * in-place path, or the reusable worktree an explicit branch names in its codebase. A
 * worktree lane without a branch gets a checkout of its own, so it never shares one.
 */
function launchCheckout(launch: PreparedWorkflowLaunch): string | undefined {
  const { cwd, isolation } = launch.execution;
  if (isolation.kind === 'in-place') return checkoutPath(cwd);
  return isolation.branch === undefined
    ? undefined
    : checkoutBranch(launch.run.codebase_id, isolation.branch);
}

export interface ReusableCheckout {
  codebaseId: string;
  branch: string;
  workingPath: string;
}

/** The checkout keys a run holds: its launch checkout, its working path, and their aliases. */
export function checkoutKeys(
  launch: PreparedWorkflowLaunch | undefined,
  workingPath: string | null | undefined,
  reusable: readonly ReusableCheckout[]
): Set<string> {
  const keys = new Set(
    [
      launch ? launchCheckout(launch) : undefined,
      workingPath ? checkoutPath(workingPath) : undefined,
    ].filter((key): key is string => key !== undefined)
  );
  for (const checkout of reusable)
    if (keys.has(checkoutBranch(checkout.codebaseId, checkout.branch)))
      keys.add(checkoutPath(checkout.workingPath));
  for (const checkout of reusable)
    if (keys.has(checkoutPath(checkout.workingPath)))
      keys.add(checkoutBranch(checkout.codebaseId, checkout.branch));
  return keys;
}

/**
 * Oldest-first holders contribute launch identities, paths and registered branch aliases. A
 * queued resume holds none until its resume is admitted (`queuedResume`).
 */
export function heldCheckouts(
  live: Iterable<
    { id: string; working_path?: string | null; launch?: PreparedWorkflowLaunch } & Partial<
      Pick<WorkflowRun, 'status' | 'metadata'>
    >
  >,
  reusable: readonly ReusableCheckout[] = []
): Map<string, string> {
  const held = new Map<string, string>();
  for (const run of live) {
    if (queuedResume(run)) continue;
    for (const key of checkoutKeys(run.launch, run.working_path, reusable))
      if (!held.has(key)) held.set(key, run.id);
  }
  return held;
}

/** The run that holds the start's item for its workflow, other than the start's own run. */
export function queuedItemHolder(
  held: ReadonlyMap<string, string>,
  start: Pick<QueuedStart, 'launch' | 'itemId'>
): string | undefined {
  return itemHolder(held, {
    runId: start.launch.run.id,
    workflow: start.launch.run.workflow_name,
    itemId: start.itemId,
  });
}

/** The run that holds the checkout `launch` locks, other than its own run. */
export function checkoutHolder(
  slot: Pick<
    ResourceSlotOccupancy,
    'heldCheckouts' | 'foreignHeldCheckouts' | 'unknownForeignCheckoutHolder'
  >,
  launch: PreparedWorkflowLaunch
): string | undefined {
  const checkout = launchCheckout(launch);
  if (checkout === undefined) return undefined;
  const holders = [
    slot.heldCheckouts.get(checkout),
    ...(readAdmissionCheckoutGuard(launch)
      ? [slot.foreignHeldCheckouts.get(checkout), slot.unknownForeignCheckoutHolder]
      : []),
  ];
  // A direct start's run row exists before its admission and holds its own checkout.
  return holders.find(holder => holder !== undefined && holder !== launch.run.id);
}
