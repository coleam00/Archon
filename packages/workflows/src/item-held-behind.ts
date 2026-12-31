/**
 * The run a start on an item waits behind, was skipped for or was refused for, as the item
 * read shows it: the one-run-per-workflow rule (`item-hold.ts`) read back over an item's runs.
 */
import { z } from 'zod';
import { itemHolder, itemHolders } from './item-hold';
import type { ItemReadSource } from './item-read';
import type { ResourceStartRequestInspection, SkippedItemStart } from './resource-start-store';
import type { QueuedItemStart } from './schemas/resource-start';
import { workflowRunStatusSchema } from './schemas/run-status';
import { runStopRequest, runStopRequestSchema } from './schemas/run-stop-request';
import type { WorkflowRun } from './schemas/workflow-run';
import { runOwnerObservationSchema } from './schemas/workflow-run-listing';

/**
 * The run of the same workflow that holds the item, which a start waits behind or was
 * refused for. `owner` is what the reading process observes about that run's execution
 * owner while its state needs one (`observeRunOwner`: running, or paused on a sub-run that
 * runs in its process). `unreachable`: its owner is gone, and only an operator moves it, by
 * `archon workflow resume` or `archon workflow abandon`. With `stopRequested`, which is absent
 * when nobody asked the run to stop, only abandon ends it as asked. A paused run without it may
 * wait on a sub-run whose process is gone: `archon workflow attention <run>` names the run to
 * move. Null when the run needs no owner now or the reader observes no owners. The engine never
 * ends that run by itself.
 */
export const itemHeldBehindSchema = z.object({
  runId: z.string(),
  workflow: z.string(),
  status: workflowRunStatusSchema,
  owner: runOwnerObservationSchema.nullable(),
  stopRequested: runStopRequestSchema.optional(),
});
export type ItemHeldBehind = z.infer<typeof itemHeldBehindSchema>;

/**
 * Who holds the item for each of its workflows, from the item's own runs (`itemHolders`),
 * and a reader of the run a start is held behind. A pending run's start request says
 * whether it was admitted.
 */
export async function itemHolds(
  source: Pick<ItemReadSource, 'store' | 'ownerLost'>,
  itemId: string,
  runs: readonly WorkflowRun[]
) {
  const requests = new Map<string, ResourceStartRequestInspection | null>();
  for (const run of runs)
    if (run.status === 'pending')
      requests.set(run.id, await source.store.getResourceStartRequest(run.id));
  // A start refused because a run held the item records that run on its cancellation.
  const cancelled = runs.filter(run => run.status === 'cancelled').map(run => run.id);
  const refusedBy = new Map<string, string>();
  if (cancelled.length > 0)
    for (const [runId, events] of await source.store.listEventsForRuns(cancelled, [
      'workflow_cancelled',
    ])) {
      const holder = events.map(event => event.data.held_by_run_id).find(id => id !== undefined);
      if (typeof holder === 'string') refusedBy.set(runId, holder);
    }
  const rows = runs.map(run => ({
    id: run.id,
    workflow_name: run.workflow_name,
    item_id: itemId,
    status: run.status,
    admitted: requests.get(run.id)?.status === 'admitted',
  }));
  const byId = new Map(runs.map(run => [run.id, run]));
  const behind = new Map<string, Promise<ItemHeldBehind>>();
  const describe = (runId: string): Promise<ItemHeldBehind> | null => {
    const run = byId.get(runId);
    if (run === undefined) return null;
    let read = behind.get(runId);
    if (read === undefined) {
      const stopRequested = runStopRequest(run);
      read = (async () => ({
        runId,
        workflow: run.workflow_name,
        status: run.status,
        owner: source.ownerLost === undefined ? null : await source.ownerLost.observe(run),
        ...(stopRequested === undefined ? {} : { stopRequested }),
      }))();
      behind.set(runId, read);
    }
    return read;
  };
  // Leave the start's own run out before choosing the oldest holder, as the claim does: an
  // admitted pending run holds the item itself and would otherwise hide a newer holder.
  const holderOf = (runId: string, workflow: string): Promise<ItemHeldBehind> | null => {
    const held = itemHolders(rows.filter(row => row.id !== runId));
    const holder = itemHolder(held, { runId, workflow, itemId });
    return holder === undefined ? null : describe(holder);
  };
  return {
    request: (runId: string) => requests.get(runId) ?? null,
    /**
     * A pending run waits behind another run of its workflow on the item: a hand start that
     * has not won its turn, or an admitted run whose claim is refused for that holder.
     */
    runHeldBehind: (run: WorkflowRun) => {
      const refused = refusedBy.get(run.id);
      if (refused !== undefined)
        return byId.get(refused)?.workflow_name === run.workflow_name ? describe(refused) : null;
      return run.status === 'pending' ? holderOf(run.id, run.workflow_name) : null;
    },
    /** A queued start waits behind its workflow's holder now, not the blocker it stored. */
    queuedHeldBehind: (start: QueuedItemStart) =>
      start.workflow === null ? null : holderOf(start.requestId, start.workflow),
    /** A skipped start keeps the blocker it was refused for. */
    skippedHeldBehind: (start: SkippedItemStart) => {
      const blocker = start.blockerRunId === null ? undefined : byId.get(start.blockerRunId);
      return blocker !== undefined && blocker.workflow_name === start.workflow
        ? describe(blocker.id)
        : null;
    },
  };
}
