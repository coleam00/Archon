/**
 * The stops and failed runs attention lists, over the store's own reads (`item-stops.ts`): what
 * holds each back that the runs alone do not say, which is a repair of a failure, a start on the
 * item with no run yet, and an item it depends on.
 */
import type { IWorkflowStore, StoppedItemRunsScope } from '@archon/workflows/store';
import { startMovesItem, type ItemStart } from '@archon/workflows/schemas/item-role';
import { itemStoppedMetadata, readItemStopped } from '@archon/workflows/schemas/run-metadata';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { isOutcomeUnknownRun } from '@archon/workflows/unknown-outcome';
// Through the namespace, so a test's mock of the module need not list every export.
import * as connection from '../db/connection';
import * as itemStopsDb from '../db/item-stops';
import * as refusedStartsDb from '../db/refused-starts';
import type { TransactionQuery } from '../db/resource-slots';
import { runsOfOneFailure, runsUnderRepair } from '../db/run-repairs';

const query: TransactionQuery = (sql, params) => connection.getDatabase().query(sql, params);

/**
 * The runs that stopped their item (`itemStopsDb.listStoppedItemRuns`, which says what the whole
 * read leaves out on a merged item), less those held back.
 *
 * A failed run is held back only while a repair of it waits or runs (`runsUnderRepair`): no
 * other start on the item hides a failure.
 *
 * A stop that is no failure and names a refused start on its item stands by the standing of each
 * (`outstandingStop`): one that no longer stops the item leaves the stop, a completed run's
 * stop whose every refusal did so is held back, and while one still stands nothing else holds
 * the stop back.
 * Any other such stop is held back by a start on the item, whoever caused it: the item waits for
 * that start, not for a decision, as its standing (`queued`) says; and
 * while an item it depends on holds it (`dependencyHold`), the rule a refusal
 * named on a stop is held by through its standing. An unprepared start holds
 * such a stop back: it names the item and waits for preparation, so the item is one thing to
 * read, under the `held` listing, not a held start beside a stale stop. A queued start holds
 * it back when it is not an observer (`ItemStart`). Once the start's run exists, the store's
 * step rule decides. A run whose outcome is unknown is never held back: only resuming or
 * abandoning it closes it.
 *
 * The reads follow the way a start moves: the candidates, then the repairs and each item's starts
 * (`listItemStarts`, unprepared before queued), then the candidates that passed, read again.
 * A start that exists at the first read and only moves forward is then seen in whatever
 * state it has reached, so a hand-off from one stage to the next does not show as a stop.
 * A queued start sent back to preparation between the starts reads can show the stop for
 * one read (`listItemStarts`). The read again only drops runs.
 */
export async function listStoppedItemRuns(
  listItemStarts: (itemId: string) => Promise<ItemStart[]>,
  scope?: StoppedItemRunsScope
): ReturnType<IWorkflowStore['listStoppedItemRuns']> {
  const candidates = await itemStopsDb.listStoppedItemRuns(scope);
  if (candidates.length === 0) return [];
  const underRepair = await runsUnderRepair();
  const startsOn = new Map<string, Promise<ItemStart[]>>();
  // The runs these checks decide on, each mapped to whether one of them held it back.
  const heldBack = new Map<string, boolean>();
  // Each stop as it reads now: only its refusals that still stop the item, or null when none does.
  const shown = new Map<string, WorkflowRun | null>();
  const heldByItem = async (itemId: string): Promise<boolean> => {
    const starts = startsOn.get(itemId) ?? listItemStarts(itemId);
    startsOn.set(itemId, starts);
    return (
      (await starts).some(startMovesItem) ||
      (await refusedStartsDb.dependencyHold(query, itemId)) !== null
    );
  };
  for (const run of candidates) {
    if ('type' in run || run.item_id === null || isOutcomeUnknownRun(run)) continue;
    const stop = await outstandingStop(run, run.item_id);
    shown.set(run.id, stop.run);
    heldBack.set(
      run.id,
      run.status === 'failed'
        ? underRepair.has(run.id)
        : stop.run === null || (!stop.refused && (await heldByItem(run.item_id)))
    );
  }
  const unheld = [...heldBack].flatMap(([id, held]) => (held ? [] : [id]));
  // A start whose run was written after the first read ends the stop by the step rule, and a
  // repair that ended since ended the failure.
  const again =
    unheld.length === 0 ? [] : await itemStopsDb.listStoppedItemRuns({ runs: unheld, items: [] });
  const stillStopped = new Set(again.map(run => ('type' in run ? run.runId : run.id)));
  return candidates
    .filter(run => 'type' in run || !heldBack.has(run.id) || stillStopped.has(run.id))
    .map(run => ('type' in run ? run : (shown.get(run.id) ?? run)));
}

/**
 * The failures no stop shows (`itemStopsDb.listRunFailures`), less those a repair holds back
 * (`runsUnderRepair`). A repair holds back its own failure only: the other failures of its timer
 * stay in the timer's entry. The repairs are read first, so the entry's count leaves theirs out;
 * one that ends in between ended its failure before the failures are read.
 *
 * A run `scope` names covers every run of the same failure (`runsOfOneFailure`), so a repair that
 * ends without completing lists the failure it held back, on no item too.
 */
export async function listRunFailures(
  scope?: StoppedItemRunsScope
): ReturnType<IWorkflowStore['listRunFailures']> {
  if (scope !== undefined && scope.runs.length === 0 && scope.items.length === 0) return [];
  const held = new Set((await runsUnderRepair()).keys());
  if (scope === undefined) return itemStopsDb.listRunFailures(held);
  const failures = await runsOfOneFailure(query, scope.runs);
  const runs = [...new Set([...failures.values()].flatMap(ids => [...ids]))];
  return itemStopsDb.listRunFailures(held, { ...scope, runs });
}

/**
 * Run `run`'s stop as it reads now on item `itemId`: each refused start it names on that item
 * (its limit's refusal, a start refused before launch) by its own standing (`refusalStanding`).
 * One held by work on the item, replaced, or moved on from, leaves the stop; the rest stay, so one
 * refusal held by an unrelated run never hides another that still asks for a decision. `run`
 * is null when a completed run's stop named such refusals and none still stops the item: what
 * it recorded is what made it a stop. A cancelled or failed run is a stop by its status, so it
 * stays, without the answered refusals. `refused` says whether one still does. The recorded stop is left as it was written. A linked start refused
 * on another item stands there, listed as its own: it stays on the stop and decides nothing.
 */
async function outstandingStop(
  run: WorkflowRun,
  itemId: string
): Promise<{ run: WorkflowRun | null; refused: boolean }> {
  const stop = readItemStopped(run.metadata);
  if (stop === undefined) return { run, refused: false };
  let refused = false;
  const answered = async (refusal: { receiptId: string; bindingId: string; workflow: string }) => {
    const start = { ...refusal, itemId };
    if (!(await refusedStartsDb.refusedOnItem(query, start))) return false;
    const { state } = await refusedStartsDb.refusalStanding(query, start);
    const isAnswered = state === 'held' || state === 'replaced' || state === 'moved_on';
    refused ||= !isAnswered;
    return isAnswered;
  };
  const { limit, refused: named = [], handOffIncomplete } = stop;
  const limitAnswered =
    limit?.receiptId !== undefined && (await answered({ ...limit, receiptId: limit.receiptId }));
  const kept = [];
  for (const refusal of named) if (!(await answered(refusal))) kept.push(refusal);
  if (!limitAnswered && kept.length === named.length) return { run, refused };
  const remaining = {
    ...(limit === undefined || limitAnswered ? {} : { limit }),
    ...(kept.length === 0 ? {} : { refused: kept }),
    ...(handOffIncomplete === undefined ? {} : { handOffIncomplete }),
  };
  if (Object.keys(remaining).length === 0 && run.status === 'completed')
    return { run: null, refused };
  const metadata = { ...run.metadata, ...itemStoppedMetadata(stop.summary, remaining) };
  return { run: { ...run, metadata }, refused };
}
