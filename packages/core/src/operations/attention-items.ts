/**
 * Reading, answering and labelling an attention queue item by its ref: the one path a
 * surface that lists items reads and acts through. Anyone who can reach the install reads
 * every item, as the list shows it. An answer, a withdrawal or a label write is first refused
 * for a kind that takes no answer, then held to the permission rule of the run behind the
 * item: for an item a paused run holds, that run's answer operation; for an ask a completed
 * run left, the rule of the run that left it.
 */
import { askIdOfRef, waitRunIdOfRef } from '@archon/workflows/attention-item-refs';
import {
  attentionQueueItemVariants,
  isHeldByRun,
  leftByRun,
  readAttentionQueueItemByRef,
  type AskQueueItem,
  type AttentionItemRefRead,
  type AttentionQueueItem,
  type AttentionQueueItemWithoutRun,
  type AttentionQueueSource,
  type RunAttentionQueueItem,
} from '@archon/workflows/attention-queue';
import { waitQueueItem, askQueueItem } from '@archon/workflows/queue-items-without-run';
import type { ItemAskClosure, StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import { legacyOccurrenceStep } from '@archon/workflows/schemas/pause-occurrence';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import type { AttentionLabels } from '@archon/workflows/schemas/wait-node';
import {
  attentionAnswerProblem,
  attentionLabels,
  attentionRevision,
  continuablePause,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { itemAct } from './item-act';
import { RunActionForbiddenError, UserLookupFailedError, type RunActor } from './run-authorization';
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
        | 'getItemAsk'
        | 'answerItemAsk'
        | 'withdrawItemAsk'
        | 'withdrawItemWaits'
        | 'getStartReceipt'
        | 'labelAttentionWait'
      >;
  };
  operations: Pick<
    WorkflowOperations,
    'answerWorkflow' | 'respondToWorkflow' | 'assertRunActionAllowed'
  >;
}

type Answerable = Extract<RunAttentionQueueItem, { kind: 'attention' | 'awaiting_response' }>;

// The kinds an answer moves; every other variant takes no answer.
const {
  attention: _ask,
  awaiting_response: _gate,
  ...takesNoAnswerVariants
} = attentionQueueItemVariants;

/**
 * An item that is open but takes no answer: every kind but a question and a gate. Each closes
 * by what its own kind names (its event, a new run, a waker, a drain, a resume or abandon),
 * never by an answer, and nothing withdraws it but an overdue wait's own `wait:` ref.
 */
export const takesNoAnswerItemSchema = z.union(Object.values(takesNoAnswerVariants));
export type TakesNoAnswerItem = z.infer<typeof takesNoAnswerItemSchema>;

const TAKES_NO_ANSWER_KINDS: ReadonlySet<string> = new Set(Object.keys(takesNoAnswerVariants));

/** Whether `item` is open but takes no answer. */
export function takesNoAnswer(item: AttentionQueueItem): item is TakesNoAnswerItem {
  return TAKES_NO_ANSWER_KINDS.has(item.kind);
}

/** What became of an answer to the item a ref names. */
export type AttentionItemAnswerResult =
  /** Nothing has this ref. */
  | { kind: 'unknown' }
  /** The item is no longer open; `closedAs` says how, for an ask. */
  | { kind: 'none'; closedAs?: ItemAskClosure }
  /** The pause the ref named is over; its run now holds `item`. */
  | { kind: 'moved'; item: AttentionQueueItem }
  | { kind: 'takes_no_answer'; item: TakesNoAnswerItem }
  /** The actor may not answer for the run behind the item; `reason` says whose it is. */
  | { kind: 'not_permitted'; reason: string }
  /** The run that left the ask was deleted, so nobody may answer it. */
  | { kind: 'run_deleted' }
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
      /** What the cancellation of a rejected gate could not clean up, when anything. */
      cleanupWarnings?: string[];
    };

/**
 * Whether an actor may act for the run behind an item: `forbidden` only when the run's rule
 * refuses them (`RunActionForbiddenError`), `run_deleted` when the run is gone, `no_run`
 * when no run holds or left the item. An actor whose user record could not be read is not a
 * verdict: it throws `UserLookupFailedError`, which a surface reports as a failure.
 */
export type AnswerPermission =
  | { kind: 'allowed'; run: WorkflowRun }
  | { kind: 'forbidden'; reason: string }
  | { kind: 'run_deleted' }
  | { kind: 'no_run' };

/** Whether an actor may answer an item: it must take an answer, and they must be allowed. */
export type AnswerVerdict = { kind: 'takes_no_answer'; item: TakesNoAnswerItem } | AnswerPermission;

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
 * Whether `actor` may act for the run behind `item`: whoever started the run, or an admin.
 * For an ask that is the run that left it; once that run is deleted, nobody may.
 */
async function answerPermission(
  deps: AttentionItemDeps,
  item: AttentionQueueItem,
  actor: RunActor
): Promise<AnswerPermission> {
  const runId = isHeldByRun(item) ? item.run.id : leftByRun(item)?.runId;
  // An ask always records the run that left it; a deleted one is `runPermission`'s to say.
  if (runId === undefined) return { kind: 'no_run' };
  return runPermission(deps, runId, actor);
}

/**
 * The one "may answer" rule: a kind that takes no answer is refused first, for anyone; then
 * the actor must be allowed to act for the run behind the item. The operations, and the
 * HTTP list's `answerRefusals`, ask it.
 */
export async function mayAnswer(
  deps: AttentionItemDeps,
  item: AttentionQueueItem,
  actor: RunActor
): Promise<AnswerVerdict> {
  if (takesNoAnswer(item)) return { kind: 'takes_no_answer', item };
  return answerPermission(deps, item, actor);
}

/** Why `verdict` refuses an answer, in words; undefined when it allows one. */
export function answerRefusalReason(verdict: AnswerVerdict): string | undefined {
  switch (verdict.kind) {
    case 'allowed':
      return undefined;
    case 'takes_no_answer':
      return 'This item takes no answer.';
    case 'forbidden':
      return verdict.reason;
    case 'run_deleted':
      return 'The run that left this ask was deleted, so nobody can answer it.';
    case 'no_run':
      return 'Nothing holds this item, so nobody can answer it.';
  }
}

/**
 * Whether the chat tool's list offers `item` to `actor`, narrowed to what they may act on, or
 * why it is withheld: nothing holds it (no run holds or left it, or its run is gone), or its
 * run is one they may not act for. The chat tool's list is the one surface that lists through
 * this rather than showing every item: an agent offered only what it can act on. Every other
 * read, `get` included, shows every item. The install's `no_waker` item names other users'
 * runs too, so it keeps only the continuations whose run the actor may act on.
 */
export async function visibleAttentionItem(
  deps: AttentionItemDeps,
  item: AttentionQueueItem,
  actor: RunActor
): Promise<
  | { kind: 'shown'; item: AttentionQueueItem; run: WorkflowRun }
  | { kind: 'withheld'; why: 'nothing_holds' | 'not_permitted' }
> {
  if (item.kind !== 'no_waker') {
    const permission = await answerPermission(deps, item, actor);
    if (permission.kind === 'allowed') return { kind: 'shown', item, run: permission.run };
    return {
      kind: 'withheld',
      why: permission.kind === 'forbidden' ? 'not_permitted' : 'nothing_holds',
    };
  }
  const continuations: typeof item.continuations = [];
  let run: WorkflowRun | undefined;
  for (const continuation of item.continuations) {
    const permission = await runPermission(deps, continuation.runId, actor);
    if (permission.kind !== 'allowed') continue;
    continuations.push(continuation);
    run ??= permission.run;
  }
  return run === undefined
    ? { kind: 'withheld', why: 'not_permitted' }
    : { kind: 'shown', item: { ...item, continuations }, run };
}

/** Whether `actor` may answer for run `runId`: whoever started it, or an admin. */
async function runPermission(
  deps: AttentionItemDeps,
  runId: string,
  actor: RunActor
): Promise<AnswerPermission> {
  // Not knowing who asks is a failure to report, never a refusal.
  if (actor.kind === 'unresolved') throw new UserLookupFailedError(actor.error);
  const run = await deps.queue.store.getWorkflowRun(runId);
  if (run === null) return { kind: 'run_deleted' };
  try {
    await deps.operations.assertRunActionAllowed(run, actor, 'respond');
    return { kind: 'allowed', run };
  } catch (error) {
    if (error instanceof RunActionForbiddenError)
      return { kind: 'forbidden', reason: error.message };
    throw error;
  }
}

/** The answer, withdrawal or label result of a verdict that refuses. */
function refusedBy(
  verdict: Exclude<AnswerVerdict, { kind: 'allowed' | 'takes_no_answer' }>
): { kind: 'not_permitted'; reason: string } | { kind: 'run_deleted' } {
  if (verdict.kind === 'forbidden') return { kind: 'not_permitted', reason: verdict.reason };
  if (verdict.kind === 'run_deleted') return verdict;
  // Every caller passes an item a run holds or left, so `no_run` cannot reach here.
  throw new Error('An item no run holds or left reached the answer permission check');
}

/**
 * Answer the item `ref` names, pinned to the pause the ref was handed out at. A kind that
 * takes no answer is refused before anyone's permission is asked; then the actor must be
 * allowed to answer for the run behind the item.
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
  if (read.kind === 'unknown' || read.kind === 'none' || read.kind === 'moved') return read;
  const { item } = read;
  const verdict = await mayAnswer(deps, item, actor);
  if (verdict.kind === 'takes_no_answer') return verdict;
  // An ask is answered by its id above, and every other kind that takes an answer is a pause
  // its run holds.
  if (!isHeldByRun(item) || (item.kind !== 'attention' && item.kind !== 'awaiting_response'))
    throw new Error(`Attention item ${item.ref} takes an answer but no run holds it`);
  if (verdict.kind !== 'allowed') return refusedBy(verdict);
  try {
    return await answerHeldItem(deps, item, verdict.run, answer, actor, via);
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
  const cleanupWarnings = 'cleanupWarnings' in result ? result.cleanupWarnings : undefined;
  return {
    kind: 'answered',
    item,
    cancelled: 'cancelled' in result && result.cancelled === true,
    continues,
    ...(cleanupWarnings !== undefined && cleanupWarnings.length > 0 ? { cleanupWarnings } : {}),
  };
}

/** What reading the item a ref names found. */
export type AttentionItemReadResult = (
  | { kind: 'found'; item: AttentionQueueItem }
  /** Nothing has this ref. */
  | { kind: 'unknown' }
  /** The item is no longer open; `closedAs` says how, for an ask. */
  | { kind: 'none'; closedAs?: ItemAskClosure }
  /** The pause the ref named is over; its run now holds `item`. */
  | { kind: 'moved'; item: AttentionQueueItem }
) &
  Pick<AttentionItemRefRead, 'run'>;

/**
 * Read the item `ref` names, as the list shows it: anyone who can reach the install reads
 * every item. A closed ask, no longer listed, is read by id and says how it closed.
 */
export async function readAttentionItem(
  deps: Pick<AttentionItemDeps, 'queue'>,
  ref: string
): Promise<AttentionItemReadResult> {
  const read = await readAttentionQueueItemByRef(deps.queue, ref);
  if (read.kind !== 'none') return read;
  const askId = askIdOfRef(ref);
  if (askId === undefined) return read;
  const ask = await deps.queue.store.getItemAsk(askId);
  if (ask === null) return { kind: 'unknown' };
  return ask.closed === null ? read : { kind: 'none', closedAs: ask.closed.as };
}

/**
 * The ask `askId` names and its queue item, read by id rather than from the open list so a
 * repeated answer finds the answered ask, and whether `actor` may act on it.
 */
async function askToAct(
  deps: AttentionItemDeps,
  askId: string,
  actor: RunActor
): Promise<
  | { kind: 'unknown' }
  | { kind: 'not_permitted'; reason: string }
  | { kind: 'run_deleted' }
  | { kind: 'found'; ask: StoredItemAsk; item: AskQueueItem }
> {
  const ask = await deps.queue.store.getItemAsk(askId);
  if (ask === null) return { kind: 'unknown' };
  const item = await askQueueItem(deps.queue.store, ask);
  const verdict = await mayAnswer(deps, item, actor);
  if (verdict.kind === 'allowed') return { kind: 'found', ask, item };
  if (verdict.kind === 'takes_no_answer')
    throw new Error(`Ask ${item.ref} read as a kind that takes no answer`);
  return refusedBy(verdict);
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
  const found = await askToAct(deps, askId, actor);
  if (found.kind !== 'found') return found;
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
  /** Nothing has this ref. */
  | { kind: 'unknown' }
  /** The actor may not act for the run behind the item; `reason` says whose it is. */
  | { kind: 'not_permitted'; reason: string }
  /** The run that left the ask was deleted, so nobody may withdraw it. */
  | { kind: 'run_deleted' }
  /** The pause the ref named is over; its run now holds `item`. */
  | { kind: 'moved'; item: AttentionQueueItem }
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
 * to the same rule: they close unmet and nothing starts. Any other ref is read; a kind that
 * takes no answer is refused as such, before anyone's permission is asked.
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
  if (askId === undefined) return withdrawOther(deps, ref);
  const found = await askToAct(deps, askId, actor);
  if (found.kind !== 'found') return found;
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
  ref: string
): Promise<AttentionItemWithdrawResult> {
  const read = await readAttentionItem(deps, ref);
  if (read.kind === 'unknown' || read.kind === 'moved') return read;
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
  const permission = await runPermission(deps, runId, actor);
  // A wait ref whose run is gone names nothing.
  if (permission.kind === 'run_deleted' || permission.kind === 'no_run') return { kind: 'unknown' };
  if (permission.kind === 'forbidden') return { kind: 'not_permitted', reason: permission.reason };
  const result = await deps.queue.store.withdrawItemWaits(runId);
  if (result.kind === 'not_found') return { kind: 'unknown' };
  if (result.kind === 'refused' && result.closedAs !== 'withdrawn')
    return { kind: 'refused', closedAs: result.closedAs };
  const item = await waitQueueItem(deps.queue.store, result.waits);
  return result.kind === 'refused'
    ? { kind: 'unchanged', item }
    : { kind: 'withdrawn', item, settled: false, startReceipts: [] };
}

/** What became of a label write on the item a ref names. */
export type AttentionItemLabelResult =
  /** Nothing has this ref. */
  | { kind: 'unknown' }
  /** The item is no longer open. */
  | { kind: 'none' }
  /** The pause the ref named is over; its run now holds `item`. */
  | { kind: 'moved'; item: AttentionQueueItem }
  | { kind: 'takes_no_answer'; item: TakesNoAnswerItem }
  /**
   * Only an open `wait: attention` pause a run holds takes labels: not a gate, an ask a
   * completed run left, or a pause from before pause identities.
   */
  | { kind: 'not_labelable'; why: 'gate' | 'ask' | 'no_pause_identity' }
  /** The actor may not act for the run behind the item; `reason` says whose it is. */
  | { kind: 'not_permitted'; reason: string }
  | { kind: 'run_deleted' }
  /** The labels after the write, and the revision it produced. */
  | { kind: 'labeled'; runId: string; revision: number; labels: AttentionLabels };

/**
 * Set and remove labels on the attention wait `ref` names, pinned to the pause the ref was
 * handed out at. Refusals that hold for anyone come first, then whose run it is. The store
 * checks again as it commits that the run is still paused, unanswered, at that pause, so a
 * write that loses a race with an answer or a new pause reads where the item is now.
 */
export async function labelAttentionItem(
  deps: AttentionItemDeps,
  ref: string,
  write: { set: AttentionLabels; unset: readonly string[] },
  actor: RunActor,
  via: RecordSurface
): Promise<AttentionItemLabelResult> {
  const read = await readAttentionQueueItemByRef(deps.queue, ref);
  if (read.kind !== 'found') return read.kind === 'none' ? { kind: 'none' } : read;
  const { item } = read;
  if (takesNoAnswer(item)) return { kind: 'takes_no_answer', item };
  if (item.kind === 'awaiting_response') return { kind: 'not_labelable', why: 'gate' };
  if (!isHeldByRun(item)) return { kind: 'not_labelable', why: 'ask' };
  const pauseId = item.run.occurrence;
  if (legacyOccurrenceStep(pauseId) !== undefined)
    return { kind: 'not_labelable', why: 'no_pause_identity' };
  const verdict = await mayAnswer(deps, item, actor);
  if (verdict.kind === 'takes_no_answer')
    throw new Error(`Attention item ${item.ref} read as a kind that takes no answer`);
  if (verdict.kind !== 'allowed') return refusedBy(verdict);
  const result = await deps.queue.store.labelAttentionWait(item.run.id, {
    pauseId,
    set: write.set,
    unset: write.unset,
    via,
  });
  if (!result.labeled) {
    // The run left the pause between the read above and the write: say where it is now.
    const again = await readAttentionQueueItemByRef(deps.queue, ref);
    return again.kind === 'moved' ? again : { kind: 'none' };
  }
  return {
    kind: 'labeled',
    runId: item.run.id,
    revision: attentionRevision(result.wait),
    labels: attentionLabels(result.wait),
  };
}
