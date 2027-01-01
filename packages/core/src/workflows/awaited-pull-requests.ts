/**
 * The pass that asks the forge about each pull request a condition waits for, and much less often
 * about the one an item without an active run left unmerged (`duePullRequests`), and records what
 * it said. The server makes one on its tick and `workflow wake` beside its observation, so it
 * needs no event source and no run. It runs outside the drain, so a slow forge delays no start,
 * and asks between two store calls, so never under the admission lock. The next host pass then
 * judges the holds from what it recorded.
 *
 * It logs when the reads of a pull request start to fail, when they need a person and when they
 * work again, and nothing in between: how the reads go is in the store, so every host agrees.
 */
import { createLogger } from '@archon/paths';
import { isRepairableChangeRead } from '@archon/workflows/hold-condition';
import type { PullRequestAnswer, ReadPullRequest } from '@archon/workflows/pull-request-read';
import { recordForgeMerge } from '@archon/workflows/item-merge-record';
import type { DuePullRequest, PullRequestReadChange } from '@archon/workflows/resource-start-store';
import { ENGINE_RECORD_SURFACE } from '@archon/workflows/schemas/record-surface';
import type { IWorkflowStore } from '@archon/workflows/store';

const log = createLogger('awaited-pull-requests');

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
  due: DuePullRequest,
  now: () => Date,
  pass: AwaitedPullRequestPass
): Promise<void> {
  const { pullRequest, projectKey } = due;
  if (!(await store.claimPullRequestRead(pullRequest, now()))) return;
  const project = await store.getProjectByKey(projectKey);
  const answer: PullRequestAnswer =
    project === null
      ? {
          failure: {
            kind: 'unknown_project',
            message: `no registered project has the key ${projectKey} the item belongs to`,
          },
        }
      : await read(pullRequest, project.id);
  // Before the merge goes on an item: a process that stops between the two leaves the item
  // without a merge, so the pull request is read again.
  const { items, change } = await store.recordPullRequestRead(pullRequest, answer, now());
  if (change !== null) logChange(due, change);
  if (!('merge' in answer)) return;
  // The merge ends a wait for the pull request whether or not it can be recorded on an item.
  pass.merged = true;
  if ('failure' in answer.merge) return;
  for (const item of items)
    await recordForgeMerge(store, item, answer.merge, {
      via: ENGINE_RECORD_SURFACE,
      fromRun: null,
    });
}

const EVENTS = {
  failing: 'awaited_pull_request.read_failing',
  needs_person: 'awaited_pull_request.read_needs_person',
  recovered: 'awaited_pull_request.read_recovered',
} as const satisfies Record<PullRequestReadChange['to'], string>;

/**
 * Names the kind of failure and never its message, which the hold shows. All are warnings, the
 * recovery too: the CLI shows nothing below one, so `workflow wake` would leave the failure open.
 */
function logChange(
  { pullRequest, projectKey, named }: DuePullRequest,
  { to, kind }: PullRequestReadChange
): void {
  if (!named && !isRepairableChangeRead(kind)) return;
  log.warn({ pullRequest, projectKey, kind }, EVENTS[to]);
}
