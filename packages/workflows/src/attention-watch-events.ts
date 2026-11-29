/**
 * What a run's row and its events say about an attention item that closed and a run that
 * ended, for the attention stream (`attention-watch.ts`).
 */
import { isDeepStrictEqual } from 'node:util';
import { askIdOfRef } from './attention-item-refs';
import { createLogger } from '@archon/paths';
import {
  heldRunOf,
  isHeldByRun,
  leftByRun,
  type AttentionQueueItem,
  type AttentionQueueItemWithoutRun,
  type AttentionQueueSource,
  type ProjectRef,
  type RunAttentionQueueItem,
} from './attention-queue';
import type { WorkflowRunDelivery } from './engine-port';
import { createStalenessContext } from './attention-staleness';
import { splitAttentionRead, type AttentionRead } from './schemas/attention-degraded';
import type { IWorkflowStore, WorkflowEventCursor, WorkflowEventPage } from './store';
import { recordSurfaceSchema } from './schemas/record-surface';
import type { WorkflowEventRow } from './schemas/workflow-event';
import {
  attentionAnswererSchema,
  attentionOccurrence,
  displayedRunOutcome,
  gateOccurrence,
  isApprovalContext,
  isGateResolved,
  isWorkflowWaitContext,
  type AttentionAnswerer,
  type AttentionAnsweringRun,
  type RunTerminalStatus,
  type WorkflowRun,
} from './schemas/workflow-run';
import type { StoredItemAsk } from './schemas/item-ask';
import { computeAskAnsweredFollowUp, type FollowUpStore } from './attention-watch-followup';
import { failedOutcomeReason, getTerminalRecord } from './terminal-record';

function getLog(): ReturnType<typeof createLogger> {
  return createLogger('workflow.attention_watch');
}

export type Resolution =
  | {
      reason: 'answered';
      answeredVia: string | null;
      answeredBy: AttentionAnswerer | null;
      answeredFromRun: AttentionAnsweringRun | null;
      answeredAt: string | null;
    }
  | { reason: 'withdrawn' };

export type Answered = Omit<Extract<Resolution, { reason: 'answered' }>, 'answeredFromRun'>;

/** How `occurrence` closed, from the row when it still records the answer. */
export function rowResolution(run: WorkflowRun, occurrence: string | null): Answered | undefined {
  if (occurrence === null) return undefined;
  const { approval, wait } = run.metadata;
  if (isApprovalContext(approval) && gateOccurrence(approval) === occurrence)
    return isGateResolved(approval)
      ? {
          reason: 'answered',
          answeredVia: approval.answeredVia ?? null,
          answeredBy: null,
          answeredAt: approval.answeredAt ?? null,
        }
      : undefined;
  if (
    isWorkflowWaitContext(wait) &&
    wait.kind === 'attention' &&
    attentionOccurrence(wait) === occurrence &&
    wait.answer !== undefined
  )
    return {
      reason: 'answered',
      answeredVia: wait.answeredVia ?? null,
      answeredBy: wait.answeredBy ?? null,
      answeredAt: wait.answeredAt ?? null,
    };
  return undefined;
}

export const answerKey = (runId: string, occurrence: string): string =>
  `${runId}\u0000${occurrence}`;

export type AnswerOrigin = Pick<Answered, 'answeredVia' | 'answeredBy'>;

/** The surface and answerer of each answer event in a page, by run and occurrence. */
export function indexAnswers(page: WorkflowEventPage): Map<string, AnswerOrigin> {
  const answers = new Map<string, AnswerOrigin>();
  for (const { event } of page.events) {
    if (event.event_type !== 'approval_received' && event.event_type !== 'wait_answered') continue;
    const { occurrence, via, by } = event.data;
    if (typeof occurrence !== 'string') continue;
    const surface = recordSurfaceSchema.safeParse(via);
    const answerer = attentionAnswererSchema.safeParse(by);
    answers.set(answerKey(event.workflow_run_id, occurrence), {
      answeredVia: surface.success ? surface.data : null,
      answeredBy: answerer.success ? answerer.data : null,
    });
  }
  return answers;
}

/** What the terminal record riding on `event` says, or nulls when it cannot be read. */
export function terminalFacts(
  event: WorkflowEventRow,
  status: RunTerminalStatus
): { outcome: string | null; firstFailedNode: string | null; reason: string[] } {
  try {
    const record = getTerminalRecord(status, [event]);
    return {
      // From the record on this event, not the run row: a replayed earlier terminal event
      // of a run that later resumed and completed must not show the later outcome.
      outcome: record
        ? displayedRunOutcome({
            status: record.status,
            outcome: record.outcome,
            completed_outcome: record.completed_outcome ?? null,
          })
        : null,
      firstFailedNode: record?.first_failed_node ?? null,
      reason:
        status === 'failed' && event.data.exit_reason === 'launch_failed'
          ? ['launch failed before the first node']
          : failedOutcomeReason(record),
    };
  } catch (error) {
    // A malformed record must not stall the stream on one row; the line still reports
    // the status, and `workflow get` remains the full read.
    getLog().warn(
      { err: error as Error, runId: event.workflow_run_id, eventId: event.id },
      'workflow.attention_watch_terminal_record_unreadable'
    );
    return { outcome: null, firstFailedNode: null, reason: [] };
  }
}

/**
 * Why an item no run holds left the list, from what the store holds for it: an ask's row
 * says whether it was answered, withdrawn or replaced. Anything else, or a row that cannot
 * be read, is `no_longer_listed`: the stream saw it go, and nothing says why.
 */
export async function closedWithoutRun(
  store: Pick<IWorkflowStore, 'getItemAsk'> & FollowUpStore,
  ref: string
) {
  const askId = askIdOfRef(ref);
  let ask: StoredItemAsk | null = null;
  let askDegraded = false;
  try {
    ask = askId === undefined ? null : await store.getItemAsk(askId);
  } catch (error) {
    getLog().warn({ err: error as Error, ref }, 'workflow.attention_watch_ask_unreadable');
    askDegraded = true;
  }
  const closed = ask?.closed ?? null;
  switch (closed?.as) {
    case 'answered': {
      const { followUp, degraded } =
        ask === null
          ? { followUp: undefined, degraded: askDegraded }
          : await computeAskAnsweredFollowUp(store, ask);
      return {
        resolution: {
          reason: 'answered',
          answeredVia: closed.act.via,
          answeredBy: closed.act.by,
          answeredFromRun: closed.act.fromRun,
          answeredAt: closed.act.at,
          ...(followUp === undefined ? {} : { followUp }),
        } as const,
        degraded,
      };
    }
    case 'withdrawn':
      return { resolution: { reason: 'withdrawn' } as const, degraded: false };
    case 'replaced':
      return {
        resolution: { reason: 'replaced', replacedByRunId: closed.byRunId } as const,
        degraded: false,
      };
    case undefined:
      return { resolution: { reason: 'no_longer_listed' } as const, degraded: askDegraded };
  }
}

/** Annotate in-query unheld items for staleness while preserving prior stale on degraded reads. */
export async function evaluateWithoutRunItems(
  source: AttentionQueueSource,
  entries: readonly AttentionRead<AttentionQueueItemWithoutRun>[],
  open: ReadonlyMap<string, AttentionQueueItem>,
  inQuery: (item: AttentionQueueItem) => boolean,
  previousUnreadable: ReadonlySet<string>,
  previousDegradedRefs: ReadonlySet<string>
): Promise<{
  now: Map<string, AttentionQueueItem>;
  unreadable: Set<string>;
  degradedRefs: Set<string>;
  shouldEmitDegraded: boolean;
}> {
  const read = splitAttentionRead(entries);
  const staleness = createStalenessContext(source);
  const degradedRefs = new Set<string>();
  const now = new Map<string, AttentionQueueItem>();
  for (const entry of read.values) {
    if (!inQuery(entry)) continue;
    const prev = open.get(entry.ref);
    const previousStale = prev && !isHeldByRun(prev) ? prev.stale : undefined;
    const evaluated = await staleness.annotateDetailed(entry, { previousStale });
    if (evaluated.degraded) degradedRefs.add(entry.ref);
    now.set(evaluated.item.ref, evaluated.item);
  }
  const unreadable = new Set(read.degraded.map(report => report.runId));
  const shouldEmitDegraded =
    [...unreadable].some(runId => !previousUnreadable.has(runId)) ||
    [...degradedRefs].some(ref => !previousDegradedRefs.has(ref));
  return { now, unreadable, degradedRefs, shouldEmitDegraded };
}

/** Recompute priority and staleness for open held items, returning only items that changed. */
export async function refreshHeldItems(
  source: AttentionQueueSource,
  store: Pick<IWorkflowStore, 'getItemPriority'>,
  open: ReadonlyMap<string, AttentionQueueItem>,
  previousDegradedRefs: ReadonlySet<string>
): Promise<{
  updated: RunAttentionQueueItem[];
  degradedRefs: Set<string>;
  shouldEmitDegraded: boolean;
}> {
  const staleness = createStalenessContext(source);
  const degradedRefs = new Set<string>();
  const updated: RunAttentionQueueItem[] = [];
  for (const item of open.values()) {
    if (!isHeldByRun(item)) continue;
    const priority =
      item.item === undefined
        ? item.priority
        : (await store.getItemPriority(item.item.id)) !== null;
    const { stale: previousStale, ...base } = item;
    const evaluated = await staleness.annotateDetailed(
      { ...base, priority } as RunAttentionQueueItem,
      {
        previousStale,
      }
    );
    if (evaluated.degraded) degradedRefs.add(item.ref);
    if (!isDeepStrictEqual(item, evaluated.item)) updated.push(evaluated.item);
  }
  const shouldEmitDegraded = [...degradedRefs].some(ref => !previousDegradedRefs.has(ref));
  return { updated, degradedRefs, shouldEmitDegraded };
}

/** What the queue reports for one run now: its row, its own item, its project. */
export interface RunView {
  run: WorkflowRun;
  item: AttentionQueueItem | null;
  project: ProjectRef | null;
}

export interface RunContext {
  workflow: string | null;
  parentRunId: string | null;
}

export function runContext(run: WorkflowRun | null): RunContext {
  return { workflow: run?.workflow_name ?? null, parentRunId: run?.parent_run_id ?? null };
}

/** The fields of a line about the delivered event's run, from the row the stream read. */
export function lifecycleFields(
  { cursor, event }: WorkflowRunDelivery,
  view: RunView | null
): { cursor: WorkflowEventCursor; project: ProjectRef | null; runId: string } & RunContext {
  return {
    cursor,
    project: view?.project ?? null,
    runId: event.workflow_run_id,
    ...runContext(view?.run ?? null),
  };
}

/** The run fields of a line about `item`, from the run that holds it or the run that left it. */
export function itemContext(item: AttentionQueueItem): RunContext {
  const run = heldRunOf(item);
  return {
    workflow: run?.workflow ?? leftByRun(item)?.workflow ?? null,
    parentRunId: run?.parentRunId ?? null,
  };
}

/** The key of `run`'s item; null for none, or when unreadable so the line still goes out. */
export async function itemKeyOf(
  store: Pick<IWorkflowStore, 'getItem'>,
  run: WorkflowRun
): Promise<string | null> {
  if (run.item_id === null) return null;
  try {
    return (await store.getItem(run.item_id))?.key ?? null;
  } catch (error) {
    getLog().warn(
      { err: error as Error, runId: run.id },
      'workflow.attention_watch_item_read_failed'
    );
    return null;
  }
}

/** How a line names an item that closed. */
export function closedItemFields(
  item: AttentionQueueItem
): { ref: string; runId?: string } & RunContext {
  return {
    ref: item.ref,
    ...(isHeldByRun(item) ? { runId: item.run.id } : {}),
    ...itemContext(item),
  };
}
