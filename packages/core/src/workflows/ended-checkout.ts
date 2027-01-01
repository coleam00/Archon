/**
 * The worktree a run is held to and whether it ended on the run's own branch. Read twice:
 * by the completion, which fails a run that changed its checkout and left it on another
 * branch (`createEndedOffBranch`), and for a run-ended or run-failed binding with
 * `checkout: "ended-run"` or an asks-settled binding with `checkout: "asking-run"`, which takes
 * its worktree's branch and the commit it ended on (`createEndedCheckout`). Both are resolved in
 * the completion, before the write that ends the run, so a start records the commit the run
 * actually ended on.
 */
import { existsSync } from 'node:fs';
import { commitOf, getCurrentBranchStrict, toRepoPath } from '@archon/git';
import type { IsolationEnvironmentRow } from '@archon/isolation/types';
import { readCheckoutHandoff, type EndedCheckout } from '@archon/workflows/schemas/resource-start';
import {
  offBranchPhrase,
  readPrHead,
  type OffBranch,
} from '@archon/workflows/schemas/start-checkout';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';

export interface EndedCheckoutDependencies {
  findEnvironmentByPath: (
    codebaseId: string,
    workingPath: string,
    createdBefore: Date
  ) => Promise<IsolationEnvironmentRow | null>;
}

/** The worktree a run worked in and the branch recorded for it, or the sentence that says why there is none. */
async function findRunWorktree(
  deps: EndedCheckoutDependencies,
  run: WorkflowRun
): Promise<{ path: string; branch: string } | { none: string }> {
  const path = run.working_path;
  if (!path || !run.codebase_id)
    return { none: `run '${run.id}' has no recorded checkout, so it left no branch` };
  const env = await deps.findEnvironmentByPath(run.codebase_id, path, new Date());
  if (!env) return { none: `run '${run.id}' ran in place at '${path}', so it left no branch` };
  if (env.provider !== 'worktree')
    return { none: `run '${run.id}' ran in a ${env.provider} environment, not a worktree` };
  if (env.status !== 'active' || !existsSync(path))
    return { none: `the worktree run '${run.id}' worked in at '${path}' is gone` };
  if (!env.branch_name)
    return { none: `the worktree of run '${run.id}' at '${path}' has no recorded branch` };
  return { path, branch: env.branch_name };
}

/**
 * Whether the worktree at `path` is on `branch`: undefined when it is, otherwise the branch it
 * is on (null for a detached HEAD). Throws when HEAD cannot be read. `current` is the reader of
 * a worktree's branch, injectable for a caller that already takes one.
 */
export async function readOffBranch(
  path: string,
  branch: string,
  current: (path: string) => Promise<string | null> = p => getCurrentBranchStrict(toRepoPath(p))
): Promise<OffBranch | undefined> {
  const on = await current(path);
  return on === branch ? undefined : { path, branch, current: on };
}

/**
 * Whether a completing run left its worktree off its own branch. Undefined when it is on it,
 * or when the run holds no branch the engine keeps it to: it worked on a copy (a throwaway
 * branch), on a pull request's head (a detached HEAD by design, though its environment records
 * a branch), in place, in another environment, or its worktree is gone. Throws when HEAD
 * cannot be read.
 */
export function createEndedOffBranch(
  deps: EndedCheckoutDependencies
): (run: WorkflowRun) => Promise<OffBranch | undefined> {
  return async run => {
    if (readCheckoutHandoff(run)?.lane === 'copy' || readPrHead(run) !== undefined)
      return undefined;
    const worktree = await findRunWorktree(deps, run);
    if ('none' in worktree) return undefined;
    return readOffBranch(worktree.path, worktree.branch);
  };
}

export function createEndedCheckout(
  deps: EndedCheckoutDependencies
): (run: WorkflowRun) => Promise<EndedCheckout> {
  return async run => {
    // A run that worked on a copy hands on what it was given: the branch it read is the
    // source's, and the copy's own branch is a throwaway nobody continues.
    const given = readCheckoutHandoff(run);
    if (given?.lane === 'copy')
      return { handoff: { runId: given.runId, branch: given.branch, commit: given.commit } };

    const worktree = await findRunWorktree(deps, run);
    if ('none' in worktree) return { refused: worktree.none };
    const { path, branch } = worktree;
    let off: OffBranch | undefined;
    let commit: string | undefined;
    try {
      off = await readOffBranch(path, branch);
      commit = await commitOf(toRepoPath(path), 'HEAD');
    } catch (error) {
      return {
        refused: `the checkout of run '${run.id}' at '${path}' could not be read: ${(error as Error).message}`,
      };
    }
    if (commit === undefined)
      return {
        refused: `the checkout of run '${run.id}' at '${path}' could not be read: its HEAD names no commit`,
      };
    if (off)
      return { refused: `the worktree of run '${run.id}' at '${path}' ${offBranchPhrase(off)}` };
    return { handoff: { runId: run.id, branch, commit } };
  };
}
