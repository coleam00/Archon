/**
 * The run list's reads (`IRunListStore`) on the file store, and what a listed run carries beside
 * its record. Every read opens each run on its own, so one unreadable file hides no other run.
 */
import {
  isAfterPosition,
  type IRunListStore,
  type ListedRunRead,
  type RunPosition,
} from '../run-list';
import { isAttentionDegraded, type AttentionRead } from '../schemas/attention-degraded';
import { readResourceStartOrigin, startCause } from '../schemas/resource-start';
import type { WorkflowRun } from '../schemas/workflow-run';
import {
  noRunCounts,
  type DashboardWorkflowRun,
  type ListedWorkflowRun,
} from '../schemas/workflow-run-listing';
import {
  foldActiveNodeIds,
  foldQueuedNodes,
  NODE_STATE_EVENT_TYPES,
  queuedNodesOf,
  type IWorkflowStore,
} from '../store';
import { createAdmissionTransaction } from './admission-transaction';
import { listRunReads, readRunState } from './commit';
import { joinedRun } from './transaction-reads';

/** Reads why each listed run started and which of its nodes are active, from its own files. */
export function listedRuns(
  root: string
): <R extends DashboardWorkflowRun>(
  run: R
) => Promise<R & Pick<ListedWorkflowRun, 'start_origin'>> {
  // Reads receipt documents only, not the bindings and requests `getStartReceipt` inspects.
  const admission = createAdmissionTransaction(root);
  return async run => {
    const active = new Set<string>();
    const queued = new Map<string, string>();
    for (const event of (await readRunState(root, run.id))?.events ?? []) {
      const type = NODE_STATE_EVENT_TYPES.find(type => type === event.event_type);
      if (type) foldActiveNodeIds(active, event.step_name, type);
      foldQueuedNodes(queued, event.step_name, event.event_type, event.data);
    }
    // The receipt stays the one owner of why a start happened; this only reads it.
    const origin = readResourceStartOrigin(run.metadata);
    const receipt = origin ? await admission.receipt(origin.receiptId) : null;
    return {
      ...run,
      start_origin: origin
        ? { bindingId: origin.bindingId, cause: receipt ? startCause(receipt) : null }
        : null,
      active_nodes: [...active],
      queued_nodes: queuedNodesOf(queued, active),
    };
  };
}

/** A run's place. One that does not read has no known start, so it sorts last. */
const positionOf = (read: AttentionRead<WorkflowRun>): RunPosition =>
  isAttentionDegraded(read)
    ? { startedAt: '', id: read.runId }
    : { startedAt: read.started_at.toISOString(), id: read.id };

export function createFileRunList(
  root: string,
  getCodebase: IWorkflowStore['getCodebase']
): IRunListStore {
  /** Every run `keep` accepts, with its place, in the one order. */
  async function placed(
    keep: (read: AttentionRead<WorkflowRun>) => boolean
  ): Promise<{ position: RunPosition; run: AttentionRead<WorkflowRun> }[]> {
    return (await listRunReads(root))
      .filter(keep)
      .map(run => ({ position: positionOf(run), run }))
      .sort((a, b) => (isAfterPosition(a.position, b.position) ? 1 : -1));
  }
  /** The project and status of an unreadable run are unknown, so only a scope of neither has it. */
  const inProject = (read: AttentionRead<WorkflowRun>, codebaseId: string | undefined): boolean =>
    codebaseId === undefined || (!isAttentionDegraded(read) && read.codebase_id === codebaseId);

  return {
    listRuns: async (query): Promise<ListedRunRead[]> => {
      const page =
        'ids' in query
          ? await placed(read =>
              query.ids.includes(isAttentionDegraded(read) ? read.runId : read.id)
            )
          : (
              await placed(
                read =>
                  inProject(read, query.codebaseId) &&
                  (query.statuses === undefined ||
                    (!isAttentionDegraded(read) && query.statuses.includes(read.status))) &&
                  (query.after === undefined || isAfterPosition(positionOf(read), query.after))
              )
            ).slice(0, query.limit);
      const listed = listedRuns(root);
      return Promise.all(
        page.map(async ({ position, run }) => ({
          position,
          run: isAttentionDegraded(run)
            ? run
            : await listed({
                ...(await joinedRun(run, getCodebase)),
                item_project_key: null,
                item_pull_request: null,
              }),
        }))
      );
    },
    countRuns: async ({ codebaseId }) => {
      const counts = noRunCounts();
      for (const read of await listRunReads(root)) {
        if (!inProject(read, codebaseId)) continue;
        counts.all++;
        if (!isAttentionDegraded(read)) counts[read.status]++;
      }
      return counts;
    },
    listOpenRunCandidates: async ({ codebaseId }) => {
      const adopted = new Set<string>();
      const failed = await placed(read => {
        if (isAttentionDegraded(read)) return false;
        if (read.adopted_from_run_id !== null) adopted.add(read.adopted_from_run_id);
        return inProject(read, codebaseId) && read.status === 'failed';
      });
      return failed.flatMap(({ position, run }) =>
        isAttentionDegraded(run) || adopted.has(run.id)
          ? []
          : // This store holds no items, so no run in it is on one, ended or not.
            [{ position, itemId: null, parentRunId: run.parent_run_id, itemHasEnd: false }]
      );
    },
  };
}
