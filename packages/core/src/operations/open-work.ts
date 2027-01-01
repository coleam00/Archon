/**
 * The open runs: failed runs nobody took over, on no item that was ended. `runList` with `open`
 * and the server's open-work inbox both take them from here. `readHoldingItemEnd` owns the end
 * rule; a run on no item stays open by the store's status and adopter rules.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { readHoldingItemEnd, type ItemEndStore } from '@archon/workflows/item-end';
import { readRunItemId } from '@archon/workflows/item-of-run';
import type { OpenRunCandidate, RunPosition } from '@archon/workflows/run-list';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { createLogger } from '@archon/paths';

export type OpenRunStore = ItemEndStore &
  Pick<IWorkflowStore, 'listOpenRunCandidates' | 'getWorkflowRunForAttention'>;

let log: ReturnType<typeof createLogger> | undefined;

/** How many candidates are checked at once, so a reader that stops early checks few too many. */
const CHECKED_AT_ONCE = 20;

/** The place of each open run, newest start first, checked as the reader asks for more. */
export async function* openRuns(
  store: OpenRunStore,
  scope: { codebaseId?: string }
): AsyncGenerator<RunPosition> {
  const candidates = await store.listOpenRunCandidates(scope);
  // Reuse shared-tree reads for this listing; the next listing must see a reopen.
  const ancestors = new Map<string, ReturnType<IWorkflowStore['getWorkflowRunForAttention']>>();
  const ends = new Map<string, Promise<boolean>>();
  const itemEnded = (itemId: string): Promise<boolean> => {
    let read = ends.get(itemId);
    if (read === undefined) {
      read = readHoldingItemEnd(store, itemId).then(end => end !== null && !('type' in end));
      ends.set(itemId, read);
    }
    return read;
  };
  const isOpen = async (candidate: OpenRunCandidate): Promise<boolean> => {
    const { position, itemId, parentRunId, itemHasEnd } = candidate;
    if (parentRunId === null) return itemId === null || !itemHasEnd || !(await itemEnded(itemId));
    // A sub-run is on its root's item, whatever its own row records.
    const rootItemId = await readRunItemId(
      { getWorkflowRun: id => readAncestor(store, id, position.id, ancestors) },
      parentRunId
    );
    return rootItemId === null || !(await itemEnded(rootItemId));
  };
  for (let start = 0; start < candidates.length; start += CHECKED_AT_ONCE) {
    const checked = await Promise.all(
      candidates
        .slice(start, start + CHECKED_AT_ONCE)
        .map(async candidate => ({ candidate, open: await isOpen(candidate) }))
    );
    for (const { candidate, open } of checked) if (open) yield candidate.position;
  }
}

/**
 * The newest `limit` open runs whose rows read, each as its own row stands; one that does not
 * read is left out.
 */
export async function readOpenRuns(
  store: OpenRunStore,
  { codebaseId, limit }: { codebaseId?: string; limit: number }
): Promise<WorkflowRun[]> {
  const open = openRuns(store, { codebaseId });
  const runs: WorkflowRun[] = [];
  let ended = false;
  while (!ended && runs.length < limit) {
    const ids: string[] = [];
    while (!ended && ids.length < limit - runs.length) {
      const next = await open.next();
      if (next.done === true) ended = true;
      else ids.push(next.value.id);
    }
    // Only a corrupt SQLite text gives a start time that is none, and the inbox formats it.
    for (const run of await Promise.all(ids.map(id => store.getWorkflowRunForAttention(id))))
      if (run !== null && !('type' in run) && Number.isFinite(run.started_at.getTime()))
        runs.push(run);
  }
  return runs;
}

async function readAncestor(
  store: OpenRunStore,
  id: string,
  candidateId: string,
  ancestors: Map<string, ReturnType<IWorkflowStore['getWorkflowRunForAttention']>>
): Promise<WorkflowRun | null> {
  let read = ancestors.get(id);
  if (read === undefined) {
    read = store.getWorkflowRunForAttention(id);
    ancestors.set(id, read);
  }
  const ancestor = await read;
  if (ancestor !== null && 'type' in ancestor) {
    log ??= createLogger('operations.open-work');
    log.error(
      { workflowRunId: candidateId, ancestorRunId: ancestor.runId },
      'open_work_ancestry_unreadable'
    );
    tellOperator(
      `Run ${ancestor.runId} cannot be read, so run ${candidateId} is listed without it.`
    );
    // Unknown ancestry cannot prove a holding end; retain and identify the candidate.
    return null;
  }
  return ancestor;
}
