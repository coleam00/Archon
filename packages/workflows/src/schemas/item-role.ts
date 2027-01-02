/**
 * Whether work on an item is a step of it, the one owner of that fact. A workflow that declares
 * `observes: true` runs on an item without being one of its steps (`observesItem`); each of its
 * runs records so when it is created (`observesItemMetadata`), and every reader of stored work
 * reads that record (`observesItemRecorded`, and `stepRun` in the SQL stores). A start with no
 * run yet carries the role its prepared launch records, or none before preparation (`ItemStart`).
 */
import type { StartCause } from './resource-start';
import { readRunStopReason } from './run-metadata';
import type { WorkflowRunStatus } from './run-status';
import { z } from 'zod';

/**
 * Set when a run of a workflow that declares `observes: true` is created: the run acts on
 * its item without being one of its steps, so the item's stop and end rules read past it
 * (see `itemFate`). Written once, in the creation write, so a pending run of a queued start
 * already carries it. Older binaries read metadata as an open record and ignore the key, so
 * they count the run as a step.
 */
export const OBSERVES_ITEM_METADATA_KEY = 'observes_item';

/**
 * Whether a workflow's runs observe their item instead of being steps of it: the one reading
 * of `observes: true`. The completion's fate, a run's creation metadata, a binding's target
 * and the pack graph's stages all ask it. A run that exists is asked through what it recorded
 * (`observesItemRecorded`, and `stepRun` in the SQL stores), which this writes.
 */
export function observesItem(workflow: { readonly observes?: boolean }): boolean {
  return workflow.observes === true;
}

/** The creation metadata that records a run as observing its item, or none for a step. */
export function observesItemMetadata(workflow: { readonly observes?: boolean }): {
  [OBSERVES_ITEM_METADATA_KEY]?: true;
} {
  return observesItem(workflow) ? { [OBSERVES_ITEM_METADATA_KEY]: true } : {};
}

/** Whether run metadata records the run as observing its item (`observesItemMetadata`). */
export function observesItemRecorded(metadata: unknown): boolean {
  return (
    metadata !== null &&
    typeof metadata === 'object' &&
    (metadata as Record<string, unknown>)[OBSERVES_ITEM_METADATA_KEY] === true
  );
}

/**
 * What a failed top-level run records about its failure.
 *
 * `true`: no stop shows it. Set in the write that marks the run failed when it observes its item
 * or is on none, and attention lists the run by it (`runFailedItems`). A step's failure stops its
 * item and is listed as that stop, and a child run's failure is its parent's, so neither sets it.
 *
 * `false`: the failure has ended, and nothing lists it again. It is stored in the write that ends
 * it: a later step on the item completed, another run of the same failure (a restart of the run, a
 * run that supersedes it, or one of theirs) completed or failed (a failed one carries the failure
 * on), a later run of the same timer (`RUN_TIMER_METADATA_KEY`) completed, or a person abandoned
 * the run, closed its timer's entry or ended its item, or the item merged.
 *
 * Absent: a step's failure that has not ended, or a run that is not failed: a resume removes the
 * key. A run that observes its item or is on none and failed before this key existed has none
 * either and is not listed, unless it failed at launch (`runFailureListed`).
 */
export const RUN_FAILED_METADATA_KEY = 'run_failed';

/** Whether a failed run's failure has ended: the key above is `false`. */
export const runFailureEnded = (run: { metadata: Record<string, unknown> }): boolean =>
  run.metadata[RUN_FAILED_METADATA_KEY] === false;

/**
 * On a step of an item, the id of the last earlier step that outlasted it: one that completed, or
 * was cancelled while live, after this one started. Written on the item's newest step in the write
 * that ends the earlier one, and read only once this run's failure has ended: the item then stands
 * at the run named here instead of at this one. Absent: no earlier step outlasted it, or an older
 * binary ended that step. The item then stands at its newest step, as it did before this key.
 */
export const OUTLASTED_BY_METADATA_KEY = 'outlasted_by';

/**
 * The timer whose work a run is, set by the store when it creates the run (`newRunMetadata`) and
 * never changed: a timer, a clock rule or an attention rule started the run, or it restarts or supersedes a run with one.
 * Absent on a run anything else started, on a sub-run, and on one an older binary created. On no
 * item, a timer's failures are one attention entry, and its next run that completes ends them all.
 */
export const RUN_TIMER_METADATA_KEY = 'timer';

/** A timer, a clock rule or an attention rule, by the pair that names it: unique in the install. */
export const runTimerSchema = z.object({
  sourceInstanceId: z.string().min(1),
  bindingId: z.string().min(1),
});
export type RunTimer = z.infer<typeof runTimerSchema>;

/** The timer whose work a run is, from its metadata, or undefined for none. */
export function readRunTimer(metadata: Record<string, unknown>): RunTimer | undefined {
  return runTimerSchema.safeParse(metadata[RUN_TIMER_METADATA_KEY]).data;
}

/** What a failing run's write adds to its metadata: the fact above, or nothing. */
export function runFailedMetadata(run: {
  item_id: string | null;
  parent_run_id: string | null;
  metadata: unknown;
}): { [RUN_FAILED_METADATA_KEY]?: true } {
  const stopsNoItem = run.item_id === null || observesItemRecorded(run.metadata);
  return run.parent_run_id === null && stopsNoItem ? { [RUN_FAILED_METADATA_KEY]: true } : {};
}

/**
 * Whether a top-level run is listed as a run failure (`listRunFailures`) rather than as its
 * item's stop: it is failed, and the key above is `true`, or absent on a run that failed at launch
 * (`launch_failed`). A launch failure ran no node, so whatever its role on the item no stop shows
 * it. It says only which of the two entries a failure is: when a failure on an item ends is the
 * store's rule, the same for both. A launch failure also stays listed on an item that ended or
 * merged, except a `checkout_handoff` one whose hand-off source run ended before the item's
 * recorded merge (`isRunFailureHidden`). It is read from its stop reason, so one written before
 * this rule is listed too.
 */
export function runFailureListed(run: {
  status: WorkflowRunStatus;
  metadata: Record<string, unknown>;
}): boolean {
  if (run.status !== 'failed') return false;
  const recorded = run.metadata[RUN_FAILED_METADATA_KEY];
  return (
    recorded === true ||
    (recorded === undefined && readRunStopReason(run.metadata)?.reason === 'launch_failed')
  );
}

/** The role a prepared launch records; an unprepared start is outside this schema. */
export const queuedItemRoleSchema = z.enum(['step', 'observer']);
export type QueuedItemRole = z.infer<typeof queuedItemRoleSchema>;

/**
 * Whether a start with no run yet moves its item on: a step, or an unprepared start, whose
 * role is not recorded yet. An observer does not, as a run that observes the item does not.
 * The one reader of that for where an item stands (`itemStanding`), for whether a start
 * holds back its item's stop (`listStoppedItemRuns` in `listed-stops.ts`), and for the item
 * read's `movesItem` on each queued start, which clients that cannot import the engine read.
 */
export function startMovesItem(start: { readonly role: QueuedItemRole | 'unprepared' }): boolean {
  return start.role !== 'observer';
}

/**
 * A start on an item that has no run yet, with what caused it and what its run will be. The
 * role is the one recorded fact, `observes_item` in the run metadata preparation writes
 * (`observesItemMetadata`): a queued request's prepared launch carries it, so its run is a
 * `step` or an `observer`. An unprepared binding (waiting to be prepared, being prepared, or
 * retrying, under the install hold or not) has no record yet, so its role is `unprepared`;
 * nothing reads its target's definition to guess one. `cause` is null for a queued start no
 * receipt carries (a hand start) or whose receipt's source actor does not read.
 * `receivedAt` is when its receipt was received, the moment its inputs were fixed; null for a
 * queued start no receipt carries. `workflow` is null when its stored launch does not read.
 */
export type ItemStart =
  | {
      phase: 'queued';
      requestId: string;
      workflow: string | null;
      receivedAt: string | null;
      cause: StartCause | null;
      role: QueuedItemRole;
    }
  | {
      phase: 'unprepared';
      /** The id it was recorded with; null for one an older binary recorded. */
      startId: string | null;
      receiptId: string;
      bindingId: string;
      workflow: string | null;
      receivedAt: string;
      cause: StartCause | null;
      role: 'unprepared';
    };
