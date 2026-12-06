/**
 * Which due continuations a wake pass on this host takes: the store's due rows, past the
 * occurrences this host gave up on: after repeated failures to read their source, or at once
 * for a checkout that was released. The give-up
 * count lives in this process and resets on restart. Kept apart from `continuation-resume`,
 * which loads workflow sources and discovery, so the attention queue reads due runs cheaply.
 */
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import {
  resumeCursorMatches,
  type IWorkflowStore,
  type WorkflowResumeCursor,
} from '@archon/workflows/store';

const structuralFailures = new Map<string, { cursor: WorkflowResumeCursor; count: number }>();
const MAX_SOURCE_FAILURES = 3;

/** How many due continuations one wake pass takes. */
export const CONTINUATION_PASS_SIZE = 25;

/**
 * The due continuations a wake pass on this host would take, in the order it takes them,
 * past the occurrences this host gave up on: the first `limit` of them. A pass takes
 * `CONTINUATION_PASS_SIZE`; the attention queue's `no_waker` item reads them all. Both use
 * this one rule, so they cannot disagree.
 */
export async function eligibleDueContinuations(
  store: Pick<IWorkflowStore, 'listDueWorkflowContinuations'>,
  now: Date,
  limit: number
): Promise<WorkflowRun[]> {
  const blockedCount = [...structuralFailures.values()].filter(
    state => state.count >= MAX_SOURCE_FAILURES
  ).length;
  // Blocked rows remain due for other hosts; fetch past them so they cannot starve this host.
  return (await store.listDueWorkflowContinuations(now, limit + blockedCount))
    .filter(run => {
      const state = structuralFailures.get(run.id);
      if (state && !resumeCursorMatches(run, state.cursor)) {
        structuralFailures.delete(run.id);
        return true;
      }
      return (state?.count ?? 0) < MAX_SOURCE_FAILURES;
    })
    .slice(0, limit);
}

/**
 * Count a failure to read the source of `runId` at `cursor`: how many there have been, and
 * whether this host now gives up on that occurrence.
 */
export function countSourceFailure(
  runId: string,
  cursor: WorkflowResumeCursor
): { count: number; gaveUp: boolean } {
  const count = (structuralFailures.get(runId)?.count ?? 0) + 1;
  structuralFailures.set(runId, { cursor, count });
  return { count, gaveUp: count >= MAX_SOURCE_FAILURES };
}

/** Give up on `runId` at `cursor` at once: a refusal no later pass can clear. */
export function giveUpOn(runId: string, cursor: WorkflowResumeCursor): void {
  structuralFailures.set(runId, { cursor, count: MAX_SOURCE_FAILURES });
}

/** Forget the source failures of `runId`, once one of its continuations was accepted. */
export function forgetSourceFailures(runId: string): void {
  structuralFailures.delete(runId);
}
