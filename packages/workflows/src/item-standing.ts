/**
 * Where an item stands: the one rule every reader of an item places it by. The item read
 * (`item-read.ts`) derives it on each read from the facts it lists; nothing about it is stored.
 */
import { z } from 'zod';
import { runPackKey } from './run-pack';
import type { AttentionQueueItem, StoppedQueueItem } from './attention-queue';
import type { WindowItem } from './item-read';
import { isContinuationRefusalReason } from './schemas/continuation-refusal';
import { pendingScheduledResume } from './schemas/run-wait';
import { waitsOn, type ItemDependency } from './item-depends-on';
import { observesItemRecorded, startMovesItem, type QueuedItemRole } from './schemas/item-role';
import { LIVE_WORKFLOW_STATUSES, type WorkflowRun } from './schemas/workflow-run';

/**
 * `runId` is the own run that says which workflow the item is on: the latest started of its
 * steps that have not ended (pending, running or paused), else the latest started of all its
 * steps. A run that observes the item (`observesItemRecorded`) is no step: it moves the item
 * nowhere, so the state below reads past it as the engine's stop and end rules do. A `failed`
 * item instead names the run whose failure the attention queue lists (`stoppedIn`), the latest
 * started when it lists several: a failure stays listed until a later step completes, so that
 * run may not be the last, and one that failed with an unknown outcome may observe the item.
 * A `stopped` item names the run whose stop the queue lists, when that is one of its own: a
 * failure started after it may have ended when it completed.
 * Null when the item has no readable step. The run's `workflow` and `pack` are in `runs`.
 *
 * `pack` is the key of the pack the item counts for: the pack `runId`'s run recorded at
 * dispatch, else the one the newest of its other runs, observers included, recorded. Only the key is needed, so
 * a run from an older build that recorded the key without the workflow's name still counts.
 * Read from what runs recorded, never from a run's public name (`run-pack.ts`). Null when no
 * run of the item recorded one.
 *
 * Its parts are the items joined to it by an active `part_of` link pointing at it; a part is
 * done when it merged, any end holds on it, or it stands `done`, as a work order counts its
 * members. What it depends on are the items its own active `depends_on` links point at
 * (`readDependsOn`); the item waits while one is open, by the rule the stop list reads too
 * (`waitsOn`): a merge or any end that holds on it, an operator's included, closes it. An
 * operator's end says nothing more happens there, so nothing will release the item but a
 * decision. The stop list also holds a quiet stop back while a step of an item it depends on
 * is live, merged or not, since that run's end can start the item's next step
 * (`listStoppedItemRuns`); once the merge closes the wait, the item stands `resting` until
 * that run's end records its next start (`queued`) or records none (`stopped`), as the
 * `resting` entry below and the CLI reference say. A queued start of a workflow that observes the item, like its run, moves it
 * nowhere (`startMovesItem`).
 *
 * Whether the item is stopped, and whether by a failure, is the attention queue's stop rule
 * (`listStoppedItemRuns`), read here as the `stopped` and `refused_start` questions the queue
 * holds for the item; standing never decides it from a run's status. A failed run that the
 * rule does not list (a later step completed, even one deleted since; a restart of it waits or
 * runs; it has a parent; it waits for a scheduled resume; or it failed at launch, which
 * `run_failed` lists) does not fail the item.
 *
 * `state`, the first that holds:
 * - `stopped`, when attention lists work on the item that nothing moves (`lost` in `SAYS_OF_ITEM`):
 *   its owner is provably gone, or the continuation host gave up on it; `runId` names that
 *   run, when the question names one of the item's own.
 * - `running`: a run of the item is running.
 * - `waiting`: a run is paused, a question is open on the item, or it waits for an event
 *   outside Archon.
 * - `queued`: a start is admitted or waits for admission and has not begun.
 * When attention lists no stop for the item, or nothing but refused starts (`refused_start`), which
 * are missing steps and do not make a finished item stopped:
 * - `done`: its change merged, or it has parts and every one of them is done.
 * - `resting`, when it has parts and no refused start: its work goes on in them, the stop list does not list a
 *   quiet stop on it (`goesOnElsewhere`), and an end its outcome recorded does not finish them.
 * - `done`, when the end that holds on it (`getHoldingItemEnd`) is the engine's: a run's
 *   outcome its workflow declares finishes the item (`returns.ends`).
 * - `resting`, when an operator's end holds on it: the end is the decision a failed or
 *   stopped item waited for, and nothing more will happen on it.
 *
 * A stop attention lists places the item by the entries below, whatever merge, parts or end
 * holds:
 * - `failed`: the queue holds a stop for a run of the item that failed.
 * - `waiting`, when the step the item is on failed with a scheduled resume still to come
 *   (`pendingScheduledResume`): a wake pass resumes it.
 * - `waiting`, when an item it depends on is not done: it waits for that item.
 * - `stopped`: the queue holds any other stop for it: a run completed and the engine recorded
 *   the stop, the asks or waits its last step left all closed and nothing followed, or its
 *   last step was cancelled while it was live; or a start was refused on it and still stands
 *   (`refused_start`); or a condition on it waits for good unless someone acts
 *   (`unmet_hold`).
 * - `resting`: nothing runs, is queued or waits, and none of the above: its last run
 *   completed with no stop recorded and left no ask or wait (a run from before stops were
 *   recorded), or failed with no stop listed, or failed and was abandoned, or it has no run; or
 *   the stop list holds its
 *   stop back for a live step of an item it depends on.
 *
 * A `failed` or `stopped` item needs a decision: it stays so while the queue lists its stop. An
 * item with an open question stands `waiting` also when the queue lists a failure beside it.
 * A newer run, a merge or an end closes an ordinary stop in the queue; a failure stays until a
 * later step completes, a person abandons it, or the item merges or ends. A run that failed with
 * an unknown outcome stays listed until it is resumed or abandoned, and the item reads `failed`
 * with it, merged or ended. A loss of ownership or a give-up closes only by resuming,
 * abandoning, executing or recovering its work. An item reads `done` only when the engine
 * knows it is.
 */
export const ITEM_STANDING_STATES = [
  'running',
  'waiting',
  'queued',
  'failed',
  'stopped',
  'done',
  'resting',
] as const;
/**
 * The states of an item in flight or waiting on a decision: every state but `done` and
 * `resting`, where nothing more happens without a new start, merge or decision. A state added
 * later joins them.
 */
export const UNSETTLED_STANDING_STATES = ITEM_STANDING_STATES.filter(
  (state): state is Exclude<(typeof ITEM_STANDING_STATES)[number], 'done' | 'resting'> =>
    state !== 'done' && state !== 'resting'
);
export const itemStandingSchema = z.object({
  runId: z.string().nullable(),
  state: z.enum(ITEM_STANDING_STATES),
  pack: z.string().nullable(),
});
export type ItemStanding = z.infer<typeof itemStandingSchema>;

/** The one rule for where an item stands; see `itemStandingSchema`. `runs` are in start order. */
export function itemStanding(facts: {
  runs: readonly Pick<WorkflowRun, 'id' | 'status' | 'metadata'>[];
  /** The item's queued starts, with the role each prepared launch records. */
  queued: readonly { readonly role: QueuedItemRole }[];
  held: readonly unknown[];
  waits: readonly unknown[];
  /** The item's questions as the attention queue lists them; a failed run's stop carries `failed`. */
  questions: readonly StandingQuestion[];
  merged: boolean;
  /**
   * Who recorded the end that holds on the item (`getHoldingItemEnd`), or null: the engine,
   * for an outcome that finishes the item (`via: 'engine'`), or an operator.
   */
  ended: 'outcome' | 'operator' | null;
  /** The item's parts, each with whether it is done (merged, ended, or standing `done`). */
  parts: readonly { done: boolean }[];
  /** What the item depends on (`readDependsOn`), each with its state. */
  dependsOn: readonly ItemDependency[];
}): ItemStanding {
  const { runs } = facts;
  const steps = runs.filter(run => !observesItemRecorded(run.metadata));
  const status = (wanted: WorkflowRun['status']): boolean =>
    steps.some(run => run.status === wanted);
  const live = steps.filter(run => LIVE_WORKFLOW_STATUSES.includes(run.status));
  const losses = facts.questions.filter(question => saysOfItem(question) === 'lost');
  const stops = facts.questions.filter(
    question => saysOfItem(question) === 'decision' || saysOfItem(question) === 'lost'
  );
  const asked = facts.questions.some(question => saysOfItem(question) === 'waits');
  const at = live.at(-1) ?? steps.at(-1);
  // Several stops can be listed: the item stands at the one whose run started last, a failure first.
  const startOrder = new Map(runs.map((run, index) => [run.id, index]));
  const orderOf = (stop: StandingQuestion): number =>
    startOrder.get(stop.stoppedIn?.runId ?? '') ?? -1;
  const stopped = stops
    .filter(stop => stop.kind === 'stopped')
    .sort((a, b) => orderOf(a) - orderOf(b));
  const failedStop = stopped.filter(stop => stop.failed !== undefined).at(-1);
  // A loss that names a run anchors the item over one that names none (a lost preparation):
  // that run is what the operator recovers. The board's reason follows the same run.
  const lost = losses.find(question => question.run !== undefined) ?? losses[0];
  const state = ((): ItemStanding['state'] => {
    if (lost !== undefined) return 'stopped';
    if (status('running')) return 'running';
    if (status('paused') || asked || facts.waits.length > 0) return 'waiting';
    // A queued start of a workflow that observes the item moves it nowhere, as its run would not.
    if (status('pending') || facts.queued.some(startMovesItem) || facts.held.length > 0)
      return 'queued';
    const finished = stops.every(stop => stop.kind === 'refused_start')
      ? finishedState(facts, stops.length > 0)
      : undefined;
    if (finished !== undefined) return finished;
    if (failedStop !== undefined) return 'failed';
    // The step the item is on failed and a wake pass resumes it by itself.
    if (at !== undefined && pendingScheduledResume(at) !== undefined) return 'waiting';
    // The stop list's own rule (`waitsOn`), so an item that waits here lists no stop there.
    if (waitsOn(facts.dependsOn).length > 0) return 'waiting';
    return stops.length > 0 ? 'stopped' : 'resting';
  })();
  // A failed item stands at the run its stop names, which a later run may have followed, and
  // which may be an observing run when its outcome is unknown.
  // An item whose owner is gone stands at the run attention names, when that is one of the
  // item's own; a sub-run is not, and its item stays where its steps have it.
  const ownRun = (id: string | undefined): string | undefined =>
    runs.find(run => run.id === id)?.id;
  const stoppedRun = state === 'stopped' ? stopped.at(-1)?.stoppedIn?.runId : undefined;
  const namedId =
    state === 'failed'
      ? failedStop?.stoppedIn?.runId
      : ownRun(lost === undefined ? stoppedRun : lost.run?.id);
  const standingAt = namedId === undefined ? at : runs.find(run => run.id === namedId);
  const keys = runs.map(runPackKey).filter(key => key !== null);
  const pack = (standingAt === undefined ? null : runPackKey(standingAt)) ?? keys.at(-1) ?? null;
  return { runId: namedId ?? at?.id ?? null, state, pack };
}

/**
 * Whether the item `read` shows is in work: something was started on it and nothing says it is
 * finished, so an order would start it a second time. An item that holds only facts (a title,
 * a priority, a landing, a link) was never started. A run that does not read counts as a start:
 * what it did is unknown.
 */
export function itemInWork(
  read: Pick<
    WindowItem,
    'runs' | 'queued' | 'held' | 'preparing' | 'questions' | 'degraded' | 'workOrder' | 'ended'
  > & { standing: Pick<ItemStanding, 'state'> }
): boolean {
  const started =
    read.runs.some(run => !run.observes) ||
    read.queued.some(start => start.movesItem) ||
    read.held.length + read.preparing.length + read.questions.length > 0 ||
    read.degraded.some(report => report.reason === 'run_unreadable');
  return started && !itemFinished(read);
}

/**
 * Whether nothing more will happen on the item: it is done, or it rests and an end holds on it. A
 * work order that rests goes on in its parts, so it is finished once they are done, ended or not.
 */
export function itemFinished(
  read: Pick<WindowItem, 'workOrder' | 'ended'> & { standing: Pick<ItemStanding, 'state'> }
): boolean {
  const { state } = read.standing;
  if (state !== 'resting') return state === 'done';
  return read.workOrder === null ? read.ended !== null : read.workOrder.state === 'done';
}

/**
 * What standing reads of a question the attention queue lists: its kind, for a stop the
 * failure it carries and the run that stopped the item, for a loss the run it names, and why
 * an unreadable run is unreadable.
 */
type StandingQuestion = Pick<AttentionQueueItem, 'kind'> &
  Partial<Pick<StoppedQueueItem, 'failed' | 'stoppedIn'>> &
  Partial<Pick<Extract<AttentionQueueItem, { kind: 'owner_lost' }>, 'run'>> &
  Partial<Pick<Extract<AttentionQueueItem, { kind: 'unreadable' }>, 'reason'>>;

type SaysOfItem = 'lost' | 'decision' | 'waits' | 'nothing';

/**
 * What each kind of question says about where its item stands:
 * - `lost`: nothing moves the work until an operator resumes, abandons, executes or recovers it,
 *   though the store says it runs, prepares or waits: the process that owned it is provably
 *   gone, or the continuation host gave up on it or was refused it because its user has to
 *   connect an account first. It stops the item even beside a running run.
 * - `decision`: it takes no answer but needs someone to act, so it does not make the item wait.
 * - `waits`: the item waits on it.
 * - `nothing`: the run is still running (stalled, being stopped, or its process on another
 *   host), it failed with no stop listed, which did not move the item, or it ended and left
 *   processes, which hold nothing.
 */
const SAYS_OF_ITEM: Record<AttentionQueueItem['kind'], SaysOfItem> = {
  owner_lost: 'lost',
  preparation_lost: 'lost',
  stopped: 'decision',
  refused_start: 'decision',
  undrained_start: 'decision',
  unmet_hold: 'decision',
  ask: 'waits',
  usage_limit: 'waits',
  // But `lost` when the continuation host gave up on the run or was refused it: `saysOfItem`
  // reads the reason.
  unreadable: 'waits',
  overdue_wait: 'waits',
  unreadable_start: 'waits',
  drain_failed: 'waits',
  usage_limited_start: 'waits',
  no_waker: 'waits',
  unread_trigger_files: 'waits',
  overdue_clock: 'waits',
  event_sources: 'waits',
  container_leaked: 'waits',
  stalled: 'nothing',
  stopping: 'nothing',
  owner_elsewhere: 'nothing',
  run_failed: 'nothing',
  processes_left: 'nothing',
};

/** What `question` says about its item: its kind's placement, but for the reasons that decide. */
function saysOfItem(question: StandingQuestion): SaysOfItem {
  return question.kind === 'unreadable' &&
    (question.reason === 'continuation_given_up' || isContinuationRefusalReason(question.reason))
    ? 'lost'
    : SAYS_OF_ITEM[question.kind];
}

/**
 * `done` or `resting` when a merge, the item's parts or an end that holds decide where an item
 * stands that nothing runs, waits or queues on and for which attention lists no stop, in
 * `itemStandingSchema`'s order; else undefined. With `missesStep`, a start refused on it still
 * stands, so an item whose parts are open does not rest.
 */
function finishedState(
  facts: Pick<Parameters<typeof itemStanding>[0], 'merged' | 'parts' | 'ended'>,
  missesStep: boolean
): 'done' | 'resting' | undefined {
  const { parts } = facts;
  // An item with no parts is not done by them: `every` holds on an empty list.
  const partsDone = parts.length > 0 && parts.every(part => part.done);
  if (facts.merged || partsDone) return 'done';
  // Its work goes on in its parts. The stop list has already hidden a quiet stop on an item
  // with parts (`goesOnElsewhere`), so with none listed nothing waits on a decision here.
  if (parts.length > 0) return missesStep ? undefined : 'resting';
  if (facts.ended === 'outcome') return 'done';
  if (facts.ended === 'operator') return 'resting';
  return undefined;
}
