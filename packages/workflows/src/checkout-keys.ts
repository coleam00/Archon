/**
 * The checkout keys a start or run holds, so admission keeps two starts off one checkout: the
 * in-place path, a reusable worktree's branch in its codebase, and the aliases between them.
 */
import type { PreparedWorkflowLaunch } from './schemas/resource-start';

const checkoutPath = (path: string): string => JSON.stringify(['path', path]);
const checkoutBranch = (codebaseId: string, branch: string): string =>
  JSON.stringify(['branch', codebaseId, branch]);

/**
 * The checkout a launch locks, when admission can know it before execution starts: the
 * in-place path, or the reusable worktree an explicit branch names in its codebase. A
 * worktree lane without a branch gets a checkout of its own, so it never shares one.
 */
export function launchCheckout(launch: PreparedWorkflowLaunch): string | undefined {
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
