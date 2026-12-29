/**
 * The pass that asks the forge about each pull request a condition waits for (`duePullRequests`)
 * and records what it said. The server makes one on its tick and `workflow wake` beside its
 * observation, so it needs no event source and no run. It runs outside the drain, so a slow forge
 * delays no start, and asks between two store calls, so never under the admission lock. The next
 * host pass then judges the holds from what it recorded.
 */
import type { PullRequestAnswer, ReadPullRequest } from '@archon/workflows/pull-request-read';
import { recordForgeMerge } from '@archon/workflows/item-merge-record';
import type { DuePullRequest } from '@archon/workflows/resource-start-store';
import type { IWorkflowStore } from '@archon/workflows/store';

export interface AwaitedPullRequestDeps {
  store: Pick<
    IWorkflowStore,
    | 'duePullRequests'
    | 'claimPullRequestRead'
    | 'recordPullRequestRead'
    | 'getProjectByKey'
    | 'recordItemMerge'
    | 'getItemLanding'
    | 'recordItemLanding'
  >;
  /** Opens one pass's reads (`openPullRequestReads`). */
  openReads: () => ReadPullRequest;
}

/** Whether a merge was seen, so held work may start, and what the pass itself failed at. */
export interface AwaitedPullRequestPass {
  merged: boolean;
  errors: Error[];
}

/**
 * Read each due pull request once. A read the forge refused is recorded with its reason and is
 * no error of the pass. One that fails here does not keep the others from being read.
 */
export async function readAwaitedPullRequests(
  deps: AwaitedPullRequestDeps,
  now: () => Date = () => new Date()
): Promise<AwaitedPullRequestPass> {
  const due = await deps.store.duePullRequests(now());
  const pass: AwaitedPullRequestPass = { merged: false, errors: [] };
  if (due.length === 0) return pass;
  const read = deps.openReads();
  for (const awaited of due)
    try {
      await readOne(deps, read, awaited, now, pass);
    } catch (error) {
      pass.errors.push(error instanceof Error ? error : new Error(String(error)));
    }
  return pass;
}

/** Take the read, record what the forge says, and record a merge on each item it is the change of. */
async function readOne(
  { store }: AwaitedPullRequestDeps,
  read: ReadPullRequest,
  { pullRequest, projectKey }: DuePullRequest,
  now: () => Date,
  pass: AwaitedPullRequestPass
): Promise<void> {
  if (!(await store.claimPullRequestRead(pullRequest, now()))) return;
  const project = await store.getProjectByKey(projectKey);
  const answer: PullRequestAnswer =
    project === null
      ? {
          failure: {
            kind: 'unknown_project',
            message: `no registered project has the key ${projectKey} the waiting item belongs to`,
          },
        }
      : await read(pullRequest, project.id);
  // Before the merge goes on an item: a process that stops between the two leaves the item
  // awaited, so the pull request is read again.
  const items = await store.recordPullRequestRead(pullRequest, answer, now());
  if (!('merge' in answer)) return;
  // The merge ends a wait for the pull request whether or not it can be recorded on an item.
  pass.merged = true;
  if ('failure' in answer.merge) return;
  for (const item of items)
    await recordForgeMerge(store, item, answer.merge, { via: 'engine', fromRun: null });
}
