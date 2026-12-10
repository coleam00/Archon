/**
 * Answering an attention queue item by its ref: the one operation a surface that lists
 * items answers through. It reads what the ref names now and does what that item needs.
 * For an item a paused run holds, that is the run's own answer operation, held to the
 * run's own permission rule. For an ask a completed run left, it is the ask's answer,
 * held to the rule of the run that left it; an ask can also be withdrawn.
 */
import { askIdOfRef, waitRunIdOfRef } from '@archon/workflows/attention-item-refs';
import {
  attentionQueueItemVariants,
  isHeldByRun,
  leftByRun,
  readAttentionQueueItemByRef,
  type AskQueueItem,
  type AttentionQueueItem,
  type AttentionQueueItemWithoutRun,
  type AttentionQueueSource,
  type RunAttentionQueueItem,
} from '@archon/workflows/attention-queue';
import { waitQueueItem, askQueueItem } from '@archon/workflows/queue-items-without-run';
import type { ItemAskClosure, StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import {
  attentionAnswerProblem,
  continuablePause,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { itemAct } from './item-act';
import { RunActionForbiddenError, type RunActor } from './run-authorization';
import {
  AttentionAnswerInvalidError,
  expectedGateForOccurrence,
  RecommendationRefusedError,
  StaleGateAnswerError,
  type AttentionAnswerRequest,
  type WorkflowOperations,
} from './workflow-operations';

export interface AttentionItemDeps {
  /** The queue every surface lists through, and the store an ask is answered in. */
  queue: AttentionQueueSource & {
    store: AttentionQueueSource['store'] &
      Pick<
        IWorkflowStore,
        'getItemAsk' | 'answerItemAsk' | 'withdrawItemAsk' | 'withdrawItemWaits' | 'getStartReceipt'
      >;
  };
  operations: Pick<
    WorkflowOperations,
    'answerWorkflow' | 'respondToWorkflow' | 'assertRunActionAllowed'
  >;
}

type Answerable = Extract<RunAttentionQueueItem, { kind: 'attention' | 'awaiting_response' }>;

const variants = attentionQueueItemVariants;

/**
 * The kinds of item that are open but take no answer: each closes by what its own kind names
 * (its event, a new run, a waker, a drain, a resume or abandon), never by an answer. The one
 * list of them: the answer's refusal, its schema and every surface's text derive from it.
 */
export const takesNoAnswerItemSchema = z.discriminatedUnion('kind', [
  variants.usage_limit,
  variants.stalled,
  variants.unreadable,
  variants.owner_lost,
  variants.overdue_wait,
  variants.stopped,
  variants.run_failed,
  variants.refused_start,
  variants.preparation_lost,
  variants.unreadable_start,
  variants.usage_limited_start,
  variants.no_waker,
]);
export type TakesNoAnswerItem = z.infer<typeof takesNoAnswerItemSchema>;

const TAKES_NO_ANSWER_KINDS: ReadonlySet<string> = new Set(
  takesNoAnswerItemSchema.options.map(option => option.shape.kind.value)
);

/** Whether `item` is open but takes no answer. */
export function takesNoAnswer(item: AttentionQueueItem): item is TakesNoAnswerItem {
  return TAKES_NO_ANSWER_KINDS.has(item.kind);
}

/** What became of an answer to the item a ref names. */
export type AttentionItemAnswerResult =
  /** Nothing the actor may answer has this ref: no such item, or one they may not answer. */
  | { kind: 'unknown' }
  /** The item is no longer open; `closedAs` says how, for an ask. */
  | { kind: 'none'; closedAs?: ItemAskClosure }
  /** The pause the ref named is over; its run now holds `item`. */
  | { kind: 'moved'; item: AttentionQueueItem }
  | { kind: 'takes_no_answer'; item: TakesNoAnswerItem }
  /**
   * A gate takes one of its decisions and has no recommendation to accept; an answered ask
   * keeps its answer, so a different one is refused.
   */
  | {
      kind: 'refused';
      reason: 'gate_has_no_recommendation' | 'gate_takes_one_decision' | 'already_answered';
    }
  /** The ask already has this answer: nothing changed. */
  | { kind: 'unchanged'; item: AskQueueItem }
  /**
   * An ask was answered; `settled` when it was the last open ask of its run's set, and
   * `startReceipts` the starts that settlement caused.
   */
  | {
      kind: 'ask_answered';
      item: AskQueueItem;
      settled: boolean;
      startReceipts: readonly SourceReceiptAcceptance[];
    }
  | {
      kind: 'answered';
      item: Answerable;
      /** The gate was rejected with no rework path, so its run is cancelled. */
      cancelled: boolean;
      /** True when a continuation host continues the run from this answer by itself. */
      continues: boolean;
    };

/** Whether an actor may answer an item, and why not when they may not. */
export type AnswerPermission =
  | { kind: 'allowed'; run: WorkflowRun }
  | { kind: 'refused'; reason: string };

/**
 * A close that settled its set and wrote no start receipt: no asks-settled binding matched,
 * for example an option no binding names, so nothing was started. Every answer surface
 * reports it with `NOTHING_STARTED`, so a stop such as "hold" reads as one and not as a
 * lost start.
 */
export function settledWithNothingStarted(result: {
  settled: boolean;
  startReceipts: readonly SourceReceiptAcceptance[];
}): boolean {
  return result.settled && result.startReceipts.length === 0;
}

export const NOTHING_STARTED =
  'No trigger binding starts on this settlement, so nothing was started.';

/**
 * Whether `actor` may answer `item`. An item's permission is its run's: whoever started the
 * run, or an admin. For an ask that is the run that left it; once that run is deleted,
 * nobody may answer the ask by this rule.
 */
export async function answerPermission(
  deps: AttentionItemDeps,
  item: AttentionQueueItem,
  actor: RunActor
): Promise<AnswerPermission> {
  const runId = isHeldByRun(item) ? item.run.id : leftByRun(item)?.runId;
  if (runId === undefined)
    return { kind: 'refused', reason: 'Nothing holds this item, so nobody can answer it.' };
  return runPermission(deps, runId, actor);
}

/**
 * Whether `item` is a start that never became a run: refused, lost in preparation, unreadable,
 * or held by a usage limit. No run holds or left it, so no run's rule can hide it.
 */
function isStartWithoutRun(item: AttentionQueueItem): boolean {
  return (
    !isHeldByRun(item) &&
    leftByRun(item) === undefined &&
    item.kind !== 'attention' &&
    item.kind !== 'no_waker'
  );
}

/**
 * `item` as `actor` may see it, with the run whose rule lets them, or undefined when they may
 * see none of it. The install's `no_waker` item names other users' runs too, so it keeps only
 * the continuations whose run the actor may act on. A start that never became a run is seen
 * by whoever sees the queue, and takes no answer. Any other item, an ask whose run is gone
 * included, is seen whole by whoever may answer it.
 */
export async function visibleAttentionItem(
  deps: AttentionItemDeps,
  item: AttentionQueueItem,
  actor: RunActor
): Promise<{ item: AttentionQueueItem; run?: WorkflowRun } | undefined> {
  if (isStartWithoutRun(item)) return { item };
  if (item.kind !== 'no_waker') {
    const permission = await answerPermission(deps, item, actor);
    return permission.kind === 'allowed' ? { item, run: permission.run } : undefined;
  }
  const continuations: typeof item.continuations = [];
  let run: WorkflowRun | undefined;
  for (const continuation of item.continuations) {
    const permission = await runPermission(deps, continuation.runId, actor);
    if (permission.kind === 'refused') continue;
    continuations.push(continuation);
    run ??= permission.run;
  }
  return run === undefined ? undefined : { item: { ...item, continuations }, run };
}

/** Whether `actor` may answer for run `runId`: whoever started it, or an admin. */
async function runPermission(
  deps: AttentionItemDeps,
  runId: string,
  actor: RunActor
): Promise<AnswerPermission> {
  const run = await deps.queue.store.getWorkflowRun(runId);
  if (run === null)
    return {
      kind: 'refused',
      reason: 'The run that left this ask was deleted, so nobody can answer it.',
    };
  try {
    await deps.operations.assertRunActionAllowed(run, actor, 'respond');
    return { kind: 'allowed', run };
  } catch (error) {
    if (error instanceof RunActionForbiddenError) return { kind: 'refused', reason: error.message };
    throw error;
  }
}

/**
 * Answer the item `ref` names, pinned to the pause the ref was handed out at. An item the
 * actor may not answer reads as `unknown`, so a guessed ref tells them nothing about it:
 * not its question and not its current ref.
 */
export async function answerAttentionItem(
  deps: AttentionItemDeps,
  ref: string,
  answer: AttentionAnswerRequest,
  actor: RunActor,
  via: RecordSurface
): Promise<AttentionItemAnswerResult> {
  const askId = askIdOfRef(ref);
  if (askId !== undefined) return answerAsk(deps, askId, answer, actor, via);
  const read = await readAttentionQueueItemByRef(deps.queue, ref);
  if (read.kind === 'unknown' || read.kind === 'none') return read;
  const visible = await visibleAttentionItem(deps, read.item, actor);
  if (visible === undefined) return { kind: 'unknown' };
  const { item, run: holder } = visible;
  // An ask is answered by its id above, so an item no run holds here takes no answer.
  if (!isHeldByRun(item))
    return takesNoAnswer(item) ? { kind: 'takes_no_answer', item } : { kind: 'unknown' };
  if (read.kind === 'moved') return read;
  if (takesNoAnswer(item)) return { kind: 'takes_no_answer', item };
  // A held item is visible only through its run's rule, which hands that run back.
  if (holder === undefined) return { kind: 'unknown' };
  try {
    return await answerHeldItem(deps, item, holder, answer, actor, via);
  } catch (error) {
    // The run left the pause between the read above and the answer: say where it is now.
    if (!(error instanceof StaleGateAnswerError)) throw error;
    const again = await readAttentionQueueItemByRef(deps.queue, ref);
    return again.kind === 'moved' ? again : { kind: 'none' };
  }
}

/** Answer the pause `item` stands for, held by run `holder`. */
async function answerHeldItem(
  deps: AttentionItemDeps,
  item: Answerable,
  holder: WorkflowRun,
  answer: AttentionAnswerRequest,
  actor: RunActor,
  via: RecordSurface
): Promise<AttentionItemAnswerResult> {
  const { id, occurrence } = item.run;
  const origin = { via, expectedGate: expectedGateForOccurrence(holder, occurrence) };
  // Judged on the run as it was answered: a host may already have continued it afterwards.
  const continues = continuablePause(holder) !== undefined;
  if (item.kind === 'attention') {
    await deps.operations.answerWorkflow(id, answer, actor, origin);
    return { kind: 'answered', item, cancelled: false, continues };
  }
  if ('recommended' in answer) return { kind: 'refused', reason: 'gate_has_no_recommendation' };
  const [decision, ...rest] = answer.choose;
  if (decision === undefined || rest.length > 0)
    return { kind: 'refused', reason: 'gate_takes_one_decision' };
  const result = await deps.operations.respondToWorkflow(id, decision, answer.text, actor, origin);
  return {
    kind: 'answered',
    item,
    cancelled: 'cancelled' in result && result.cancelled === true,
    continues,
  };
}

/** What reading the item a ref names found, as `actor` may see it. */
export type AttentionItemReadResult =
  | { kind: 'found'; item: AttentionQueueItem }
  /** Nothing the actor may see has this ref. */
  | { kind: 'unknown' }
  /** The item is no longer open; `closedAs` says how, for an ask. */
  | { kind: 'none'; closedAs?: ItemAskClosure }
  /** The pause the ref named is over; its run now holds `item`. */
  | { kind: 'moved'; item: AttentionQueueItem };

/**
 * Read the item `ref` names, held to the rule an answer is: an item the actor may not
 * answer reads as `unknown`, as it does for an answer. A closed ask says how it closed.
 */
export async function readAttentionItem(
  deps: AttentionItemDeps,
  ref: string,
  actor: RunActor
): Promise<AttentionItemReadResult> {
  const read = await readAttentionQueueItemByRef(deps.queue, ref);
  if (read.kind === 'unknown') return read;
  if (read.kind === 'none') {
    const askId = askIdOfRef(ref);
    if (askId === undefined) return read;
    // A closed ask is no longer listed: read it by id, held to its run's rule.
    const found = await answerableAsk(deps, askId, actor);
    if (found === undefined) return { kind: 'unknown' };
    return found.ask.closed === null ? read : { kind: 'none', closedAs: found.ask.closed.as };
  }
  const visible = await visibleAttentionItem(deps, read.item, actor);
  if (visible === undefined) return { kind: 'unknown' };
  return { kind: read.kind, item: visible.item };
}

/** The ask `askId` names and its queue item, when `actor` may answer it. */
async function answerableAsk(
  deps: AttentionItemDeps,
  askId: string,
  actor: RunActor
): Promise<{ ask: StoredItemAsk; item: AskQueueItem } | undefined> {
  // Read by id, not from the open list, so a repeated answer finds the answered ask.
  const ask = await deps.queue.store.getItemAsk(askId);
  if (ask === null) return undefined;
  const item = await askQueueItem(deps.queue.store, ask);
  const permission = await answerPermission(deps, item, actor);
  return permission.kind === 'allowed' ? { ask, item } : undefined;
}

/** The option `ask` recommends, as an answer accepting the recommendation chooses it. */
function recommendedAskOption(ask: StoredItemAsk, item: AskQueueItem): string {
  if (ask.ask.recommendation === null)
    throw new RecommendationRefusedError(
      'none_recorded',
      `Ask ${item.ref} has no recommendation to accept. Choose one of its options.`
    );
  return ask.ask.recommendation.option;
}

async function answerAsk(
  deps: AttentionItemDeps,
  askId: string,
  request: AttentionAnswerRequest,
  actor: RunActor,
  via: RecordSurface
): Promise<AttentionItemAnswerResult> {
  const found = await answerableAsk(deps, askId, actor);
  if (found === undefined) return { kind: 'unknown' };
  const { ask, item } = found;
  const text = request.text ?? '';
  const choose = 'recommended' in request ? [recommendedAskOption(ask, item)] : request.choose;
  const problem = attentionAnswerProblem(item, { choose, text });
  if (problem !== undefined) throw new AttentionAnswerInvalidError(`Ask ${item.ref} ${problem}`);
  const [decision = ''] = choose;
  const result = await deps.queue.store.answerItemAsk({
    askId,
    answer: { decision, text },
    ...(await itemAct(deps.queue.store, actor, via)),
  });
  switch (result.kind) {
    case 'not_found':
      return { kind: 'unknown' };
    case 'closed':
      return {
        kind: 'ask_answered',
        item,
        settled: result.settled,
        startReceipts: result.startReceipts,
      };
    case 'unchanged':
      return { kind: 'unchanged', item };
    case 'refused':
      return result.ask.closed?.as === 'answered'
        ? { kind: 'refused', reason: 'already_answered' }
        : { kind: 'none', ...(result.ask.closed ? { closedAs: result.ask.closed.as } : {}) };
  }
}

/** What became of withdrawing the item a ref names. */
export type AttentionItemWithdrawResult =
  /** Nothing the actor may withdraw has this ref. */
  | { kind: 'unknown' }
  /** The item is no longer open. */
  | { kind: 'none' }
  /** The item is open and takes no answer, so nothing withdraws it either; `item` says what does. */
  | { kind: 'takes_no_answer'; item: TakesNoAnswerItem }
  /** Only an ask or the waits a completed run left can be withdrawn. */
  | { kind: 'not_an_ask' }
  /** The ask was answered or replaced, or the waits met or replaced; that close stands. */
  | { kind: 'refused'; closedAs: 'answered' | 'replaced' | 'met' }
  /** The ask or the waits were already withdrawn: nothing changed. */
  | { kind: 'unchanged'; item: AttentionQueueItemWithoutRun }
  /**
   * `settled` when it was the last open ask of its run's set; see `ask_answered`. Waits
   * settle nothing and start nothing when withdrawn.
   */
  | {
      kind: 'withdrawn';
      item: AttentionQueueItemWithoutRun;
      settled: boolean;
      startReceipts: readonly SourceReceiptAcceptance[];
    };

/**
 * Withdraw the ask `ref` names: it closes unanswered. Held to the rule an answer is, and
 * settles its set as an answer does. A wait ref withdraws the open waits its run left, held
 * to the same rule: they close unmet and nothing starts.
 */
export async function withdrawAttentionItem(
  deps: AttentionItemDeps,
  ref: string,
  actor: RunActor,
  via: RecordSurface
): Promise<AttentionItemWithdrawResult> {
  const waitingRunId = waitRunIdOfRef(ref);
  if (waitingRunId !== undefined) return withdrawWaits(deps, waitingRunId, actor);
  const askId = askIdOfRef(ref);
  if (askId === undefined) return withdrawOther(deps, ref, actor);
  const found = await answerableAsk(deps, askId, actor);
  if (found === undefined) return { kind: 'unknown' };
  const result = await deps.queue.store.withdrawItemAsk({
    askId,
    ...(await itemAct(deps.queue.store, actor, via)),
  });
  switch (result.kind) {
    case 'not_found':
      return { kind: 'unknown' };
    case 'closed':
      return {
        kind: 'withdrawn',
        item: found.item,
        settled: result.settled,
        startReceipts: result.startReceipts,
      };
    case 'unchanged':
      return { kind: 'unchanged', item: found.item };
    case 'refused':
      return {
        kind: 'refused',
        closedAs: result.ask.closed?.as === 'answered' ? 'answered' : 'replaced',
      };
  }
}

/** What withdrawing a ref that names neither an ask nor waits meets: it is read as `get` reads it. */
async function withdrawOther(
  deps: AttentionItemDeps,
  ref: string,
  actor: RunActor
): Promise<AttentionItemWithdrawResult> {
  const read = await readAttentionItem(deps, ref, actor);
  if (read.kind === 'unknown') return read;
  if (read.kind === 'none') return { kind: 'none' };
  return takesNoAnswer(read.item)
    ? { kind: 'takes_no_answer', item: read.item }
    : { kind: 'not_an_ask' };
}

async function withdrawWaits(
  deps: AttentionItemDeps,
  runId: string,
  actor: RunActor
): Promise<AttentionItemWithdrawResult> {
  const run = await deps.queue.store.getWorkflowRun(runId);
  if (run === null) return { kind: 'unknown' };
  try {
    await deps.operations.assertRunActionAllowed(run, actor, 'respond');
  } catch (error) {
    if (error instanceof RunActionForbiddenError) return { kind: 'unknown' };
    throw error;
  }
  const result = await deps.queue.store.withdrawItemWaits(runId);
  if (result.kind === 'not_found') return { kind: 'unknown' };
  if (result.kind === 'refused' && result.closedAs !== 'withdrawn')
    return { kind: 'refused', closedAs: result.closedAs };
  const item = await waitQueueItem(deps.queue.store, result.waits);
  return result.kind === 'refused'
    ? { kind: 'unchanged', item }
    : { kind: 'withdrawn', item, settled: false, startReceipts: [] };
}
