/**
 * What a wake pass on this host takes. Of the questions finished runs left: the sets with one
 * past its deadline (`dueAskSets`). Of the due continuations: the store's due rows, past the runs of
 * another Archon home and the occurrences this host gave up on after repeated failures to read
 * their source. The give-up count lives in this process and resets on restart. Kept apart from
 * `continuation-resume`, which loads workflow discovery, so the attention queue reads due runs
 * cheaply.
 */
import { asksStillOpen } from '@archon/workflows/queue-items-without-run';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { isAskDue, type StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import { readContinuationRefusal } from '@archon/workflows/schemas/continuation-refusal';
import { locateRunSource } from '@archon/workflows/workflow-source';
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
 * past the runs it leaves alone (`takenHere`): the first `limit` of them. A pass takes
 * `CONTINUATION_PASS_SIZE`; the attention queue's `no_waker` item and the CLI's wait for its own
 * run read them all. All use this one rule, so they cannot disagree.
 */
export async function eligibleDueContinuations(
  store: Pick<IWorkflowStore, 'listDueWorkflowContinuations' | 'canBeShared'>,
  now: Date,
  limit: number
): Promise<WorkflowRun[]> {
  return store.listDueWorkflowContinuations(
    now,
    limit,
    async run => !gaveUpOn(run) && (await takenHere(store, run))
  );
}

/** The questions of one finished run that are past their deadline. */
export interface DueAskSet {
  /** The due asks of the set; any of them names it to `expireItemAsks`. */
  asks: readonly [StoredItemAsk, ...StoredItemAsk[]];
  /** The run that left them; null once it was deleted. */
  run: WorkflowRun | null;
}

/**
 * The sets of asks a wake pass on this host expires, oldest first, and the attention queue's
 * `no_waker` item lists while none passes: open past their deadline, on an item whose end does
 * not hold. Another home's set is left to that home, which has the trigger files that start on
 * it: a set settles once, so expiring it here would start nothing for good. An ask that does not
 * read is left out.
 */
export async function dueAskSets(
  store: Pick<
    IWorkflowStore,
    'listOpenItemAsks' | 'getHoldingItemEnd' | 'getWorkflowRun' | 'canBeShared'
  >,
  now: Date
): Promise<DueAskSet[]> {
  const due = (await store.listOpenItemAsks()).filter(
    (ask): ask is StoredItemAsk => !isAttentionDegraded(ask) && isAskDue(ask, now)
  );
  const byRun = new Map<string, [StoredItemAsk, ...StoredItemAsk[]]>();
  for (const ask of await asksStillOpen(store, due)) {
    const set = byRun.get(ask.runId);
    if (set === undefined) byRun.set(ask.runId, [ask]);
    else set.push(ask);
  }
  const sets: DueAskSet[] = [];
  for (const [runId, asks] of byRun) {
    const run = await store.getWorkflowRun(runId);
    if (run !== null && (await locateRunSource(store, run)).kind === 'other_home') continue;
    sets.push({ asks, run });
  }
  return sets;
}

/** Whether this host gave up on the occurrence `run` is due for; a newer one starts over. */
function gaveUpOn(run: WorkflowRun): boolean {
  const state = structuralFailures.get(run.id);
  if (state === undefined) return false;
  if (!resumeCursorMatches(run, state.cursor)) {
    structuralFailures.delete(run.id);
    return false;
  }
  return state.count >= MAX_SOURCE_FAILURES;
}

/**
 * Whether `run` is this home's to continue. Another home's run is not. One whose files are
 * missing here and that names no home is taken once, to record that for attention
 * (`source_home_unknown`); after that it waits for the home that has the files.
 */
async function takenHere(
  store: Pick<IWorkflowStore, 'canBeShared'>,
  run: WorkflowRun
): Promise<boolean> {
  const { kind } = await locateRunSource(store, run);
  if (kind === 'other_home') return false;
  return kind !== 'home_unknown' || readContinuationRefusal(run)?.reason !== 'source_home_unknown';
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

/** Forget the source failures of `runId`, once one of its continuations was accepted. */
export function forgetSourceFailures(runId: string): void {
  structuralFailures.delete(runId);
}
