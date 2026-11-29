/**
 * Answering an attention queue item by its ref: the one operation a surface that lists
 * items answers through. It reads what the ref names now and does what that item needs.
 * For an item a paused run holds, that is the run's own answer operation, held to the
 * run's own permission rule. For an ask a completed run left, it is the ask's answer,
 * held to the rule of the run that left it; an ask can also be withdrawn.
 */
import { askIdOfRef, waitRunIdOfRef } from '@archon/workflows/attention-item-refs';
import {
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
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import {
  attentionAnswerProblem,
  continuablePause,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { itemAct } from './item-act';
import { RunActionForbiddenError, type RunActor } from './run-authorization';
import {
  AttentionAnswerInvalidError,
  expectedGateForOccurrence,
  RecommendationRefusedError,
  StaleRevisionError,
  type AttentionAnswerRequest,
  type WorkflowOperations,
} from './workflow-operations';

export interface AttentionItemDeps {
  /** The queue every surface lists through, and the store an ask is answered in. */
  queue: AttentionQueueSource & {
    store: AttentionQueueSource['store'] &
      Pick<
        IWorkflowStore,
        'getItemAsk' | 'answerItemAsk' | 'withdrawItemAsk' | 'withdrawItemWaits'
      >;
  };
  operations: Pick<
    WorkflowOperations,
    'answerWorkflow' | 'respondToWorkflow' | 'assertRunActionAllowed'
  >;
}

type Answerable = Extract<RunAttentionQueueItem, { kind: 'attention' | 'awaiting_response' }>;

export interface AnswerAttentionItemOptions {
  expectedRevision?: number;
}

/** What became of an answer to the item a ref names. */
export type AttentionItemAnswerResult =
  /** Nothing the actor may answer has this ref: no such item, or one they may not answer. */
  | { kind: 'unknown' }
  /** The item is no longer open. */
  | { kind: 'none' }
  /** The pause the ref named is over; its run now holds `item`. */
  | { kind: 'moved'; item: AttentionQueueItem }
  /** The item's revision changed since the caller read it. */
  | { kind: 'stale_revision'; expected: number; actual: number }
  | {
      kind: 'takes_no_answer';
      item: Extract<
        AttentionQueueItem,
        {
          kind:
            | 'usage_limit'
            | 'unreadable'
            | 'owner_lost'
            | 'overdue_wait'
            | 'stopped'
            | 'refused_start'
            | 'preparation_lost'
            | 'unreadable_start'
            | 'next_member_ready'
            | 'stale_ready';
        }
      >;
    }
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
async function ensureUnheldPermission(
  deps: AttentionItemDeps,
  item: AttentionQueueItem,
  actor: RunActor
): Promise<boolean> {
  if (actor.kind === 'unidentified') return false;
  if (leftByRun(item) === undefined) return true;
  return (await answerPermission(deps, item, actor)).kind === 'allowed';
}

export async function answerAttentionItem(
  deps: AttentionItemDeps,
  ref: string,
  answer: AttentionAnswerRequest,
  actor: RunActor,
  via: RecordSurface,
  options?: AnswerAttentionItemOptions
): Promise<AttentionItemAnswerResult> {
  const askId = askIdOfRef(ref);
  if (askId !== undefined) return answerAsk(deps, askId, answer, actor, via, options);
  const read = await readAttentionQueueItemByRef(deps.queue, ref);
  if (read.kind === 'unknown' || read.kind === 'none') return read;
  const { item } = read;
  if (!isHeldByRun(item) && item.kind !== 'attention') {
    return (await ensureUnheldPermission(deps, item, actor))
      ? { kind: 'takes_no_answer', item }
      : { kind: 'unknown' };
  }
  const permission = await answerPermission(deps, item, actor);
  if (permission.kind === 'refused' || !isHeldByRun(item)) return { kind: 'unknown' };
  if (read.kind === 'moved') return read;
  if (item.kind === 'usage_limit' || item.kind === 'unreadable' || item.kind === 'owner_lost') {
    return { kind: 'takes_no_answer', item };
  }
  if (options?.expectedRevision !== undefined && item.revision !== options.expectedRevision) {
    return { kind: 'stale_revision', expected: options.expectedRevision, actual: item.revision };
  }
  return answerHeldRunItem(
    deps,
    item,
    permission.run,
    answer,
    actor,
    via,
    options?.expectedRevision
  );
}

async function answerHeldRunItem(
  deps: AttentionItemDeps,
  item: Answerable,
  holder: WorkflowRun,
  answer: AttentionAnswerRequest,
  actor: RunActor,
  via: RecordSurface,
  expectedRevision: number | undefined
): Promise<AttentionItemAnswerResult> {
  const { id, occurrence } = item.run;
  const origin = { via, expectedGate: expectedGateForOccurrence(holder, occurrence) };
  // Judged on the run as it was answered: a host may already have continued it afterwards.
  const continues = continuablePause(holder) !== undefined;
  if (item.kind === 'attention') {
    try {
      if (expectedRevision === undefined) {
        await deps.operations.answerWorkflow(id, answer, actor, origin);
      } else {
        await deps.operations.answerWorkflow(id, answer, actor, origin, { expectedRevision });
      }
    } catch (error) {
      if (error instanceof StaleRevisionError) {
        return { kind: 'stale_revision', expected: error.expected, actual: error.actual };
      }
      throw error;
    }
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
  via: RecordSurface,
  options?: AnswerAttentionItemOptions
): Promise<AttentionItemAnswerResult> {
  const found = await answerableAsk(deps, askId, actor);
  if (found === undefined) return { kind: 'unknown' };
  const { ask, item } = found;
  if (options?.expectedRevision !== undefined && item.revision !== options.expectedRevision) {
    return { kind: 'stale_revision', expected: options.expectedRevision, actual: item.revision };
  }
  // An ask's queue revision is always 1 (no label write advances it), so this read is the
  // revision check; the closing write still refuses a closed or replaced ask.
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
        : { kind: 'none' };
  }
}

/** What became of withdrawing the item a ref names. */
export type AttentionItemWithdrawResult =
  /** Nothing the actor may withdraw has this ref. */
  | { kind: 'unknown' }
  /**
   * Only an ask or the waits a completed run left can be withdrawn; a paused run's item is
   * answered.
   */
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
  if (askId === undefined) return { kind: 'not_an_ask' };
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
