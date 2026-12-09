/**
 * The checkout keys a start or run holds, so admission keeps two starts off one checkout: the
 * in-place path, a reusable worktree's branch in its codebase, and the aliases between them.
 */
import { resolve } from 'node:path';
import type { ResourceSlotOccupancy } from './resource-start-store';
import { readAdmissionCheckoutGuard, type PreparedWorkflowLaunch } from './schemas/prepared-launch';

/**
 * The key of the checkout at `path`, and the one identity of a checkout path: `B`, `B/` and
 * `B/.` are one checkout. A link is another path: `CheckoutPath` carries its other spellings.
 */
export const pathCheckout = (path: string): string => JSON.stringify(['path', resolve(path)]);
/** Whether two paths name one checkout (`pathCheckout`). */
export const sameCheckout = (a: string | null, b: string): boolean =>
  a !== null && pathCheckout(a) === pathCheckout(b);

/**
 * A checkout path as the engine resolved it before a lock: its canonical form (`path`,
 * `canonicalPath`) and every spelling that stored records hold for that directory, `path`
 * first. A record written through a symbolic link, by an older binary, keeps its spelling, so
 * the rule compares a recorded path with each of them, by text, and reads no file under a lock.
 */
export interface CheckoutPath {
  path: string;
  spellings: readonly string[];
}

/** A path with no other spelling known, for a caller that resolved none. */
export const onePath = (path: string): CheckoutPath => ({ path, spellings: [path] });

/** Whether `recorded` names the checkout `at`, in any of its spellings. */
export const atCheckout = (recorded: string | null, at: CheckoutPath): boolean =>
  at.spellings.some(spelling => sameCheckout(recorded, spelling));

const checkoutBranch = (codebaseId: string, branch: string): string =>
  JSON.stringify(['branch', codebaseId, branch]);

/**
 * The checkout a launch locks, when admission can know it before execution starts: the
 * in-place path, or the reusable worktree an explicit branch names in its codebase. A
 * worktree lane without a branch gets a checkout of its own, so it never shares one.
 */
export function launchCheckout(launch: PreparedWorkflowLaunch): string | undefined {
  const { cwd, isolation } = launch.execution;
  if (isolation.kind === 'in-place') return pathCheckout(cwd);
  return isolation.branch === undefined
    ? undefined
    : checkoutBranch(launch.run.codebase_id, isolation.branch);
}

/** A registered worktree under one branch a start can name it by. */
export interface ReusableCheckout {
  codebaseId: string;
  branch: string;
  workingPath: string;
}

/**
 * Every branch a start can name an active worktree by: the one a task start asked for
 * (`workflow_id`), and the branch git has checked out there, which a hand-off continues on.
 * The two differ for a worktree on a generated branch.
 */
export function reusableCheckouts(
  environments: Iterable<{
    codebase_id: string;
    workflow_type: string;
    workflow_id: string;
    provider: string;
    branch_name: string | null;
    working_path: string;
  }>
): ReusableCheckout[] {
  const reusable: ReusableCheckout[] = [];
  for (const env of environments) {
    const branches = new Set([
      ...(env.workflow_type === 'task' ? [env.workflow_id] : []),
      ...(env.provider === 'worktree' && env.branch_name ? [env.branch_name] : []),
    ]);
    for (const branch of branches)
      reusable.push({ codebaseId: env.codebase_id, branch, workingPath: env.working_path });
  }
  return reusable;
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
      workingPath ? pathCheckout(workingPath) : undefined,
    ].filter((key): key is string => key !== undefined)
  );
  for (const checkout of reusable)
    if (keys.has(checkoutBranch(checkout.codebaseId, checkout.branch)))
      keys.add(pathCheckout(checkout.workingPath));
  for (const checkout of reusable)
    if (keys.has(pathCheckout(checkout.workingPath)))
      keys.add(checkoutBranch(checkout.codebaseId, checkout.branch));
  return keys;
}

/** Oldest-first holders contribute launch identities, paths and registered branch aliases. */
export function heldCheckouts(
  live: Iterable<{ id: string; working_path?: string | null; launch?: PreparedWorkflowLaunch }>,
  reusable: readonly ReusableCheckout[] = []
): Map<string, string> {
  const held = new Map<string, string>();
  for (const run of live) {
    for (const key of checkoutKeys(run.launch, run.working_path, reusable))
      if (!held.has(key)) held.set(key, run.id);
  }
  return held;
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
