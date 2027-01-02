/**
 * The answers on an item, built from what the store recorded: an answer to a question or
 * gate from its run event, the item's rulings, and the answers and settlements of its asks.
 * `itemAnswerSchema` here owns each entry's shape and `itemAnswerTimeline` the list: which
 * entries, in what order, and which cannot be read. The item read lists it as it is; core's
 * `itemAnswers` projects it for a binding's `{item: 'answers'}`.
 */
import { z } from 'zod';
import { askItemRef } from './attention-item-refs';
import { splitAttentionRead, type AttentionRead } from './schemas/attention-degraded';
import { askSettlementCounts, chosenAskOption, type StoredItemAsk } from './schemas/item-ask';
import { isAttentionExpiry } from './schemas/run-wait';
import { itemRulingSchema, type ItemRulingRead } from './schemas/item-ruling';
import { recordSurfaceSchema } from './schemas/record-surface';
import {
  attentionAnswererProofSchema,
  attentionAnsweringRunSchema,
  storedAttentionAnswererSchema,
  storedAttentionAnswerSchema,
} from './schemas/workflow-run';
import type { WorkflowEventRow } from './schemas/workflow-event';

/**
 * Where an answer was recorded. A field the event row does not carry is null, so an older
 * row still reads as an answer with its run, node and time.
 */
const answerFields = {
  runId: z.string(),
  node: z.string().nullable(),
  occurrence: z.string().nullable(),
  at: z.string(),
  via: recordSurfaceSchema.nullable(),
};

/**
 * One recorded answer: `attention` answers a question (`wait_answered`), `gate` resolves an
 * approval gate (`approval_received`), `ruling` is a decision recorded on the item with no
 * question asked (`ItemRuling`), which no run holds. `text` on a gate is its comment, or a
 * rejection's reason. A withdrawn ruling stays, with `withdrawn` set. `ask` answers or
 * withdraws an ask a completed run left, and `asks_settled` records that the last open ask
 * of that run's set closed, with how many were answered and withdrawn: `answered: 0` means
 * nothing was, and `expired` says how many of the answers the engine gave at a deadline. Both read from the item's ask rows, not from run events, so they stay on the
 * item after the run that left the asks is deleted; `runId` names that run, `node` and
 * `occurrence` are null. A set that a newer one replaced before it closed never settles. A
 * set with an ask row that cannot be read does not settle in the read either; `degraded`
 * names its run.
 */
export const itemAnswerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('attention'),
    ...answerFields,
    answer: storedAttentionAnswerSchema.nullable(),
    by: storedAttentionAnswererSchema.nullable(),
    /** How `by`'s name was established; null when the record does not say. */
    byProof: attentionAnswererProofSchema.nullable(),
    /** Reported from the answering run's environment and not verified. */
    fromRun: attentionAnsweringRunSchema.nullable(),
  }),
  z.object({
    kind: z.literal('gate'),
    ...answerFields,
    decision: z.string().nullable(),
    text: z.string().nullable(),
  }),
  itemRulingSchema,
  z.object({
    kind: z.literal('ask'),
    ...answerFields,
    /** The ask's ref, as the queue listed it. */
    ref: z.string(),
    /** What was asked. */
    question: z.string(),
    /** The name its workflow gave the ask (`returns.names`); absent on an ask without one. */
    name: z.string().optional(),
    /** Null for a withdrawal. */
    answer: storedAttentionAnswerSchema.nullable(),
    /** The option the answer chose and what it does; null when none is recorded. */
    chosen: z.object({ id: z.string(), does: z.string() }).nullable(),
    withdrawn: z.boolean(),
    by: storedAttentionAnswererSchema.nullable(),
    /** How `by`'s name was established; null when the record does not say. */
    byProof: attentionAnswererProofSchema.nullable(),
    /** Reported from the answering run's environment and not verified. */
    fromRun: attentionAnsweringRunSchema.nullable(),
  }),
  z.object({
    kind: z.literal('asks_settled'),
    ...answerFields,
    ...askSettlementCounts,
  }),
]);
export type ItemAnswer = z.infer<typeof itemAnswerSchema>;

/** Every answer kind, checked against `ItemAnswer` so a new kind cannot be left out. */
export const itemAnswerKindSchema = z.enum({
  attention: 'attention',
  gate: 'gate',
  ruling: 'ruling',
  ask: 'ask',
  asks_settled: 'asks_settled',
} satisfies { [Kind in ItemAnswer['kind']]: Kind });

function field<T>(schema: z.ZodType<T>, value: unknown): T | null {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A recorded answer to a question or a gate, from its event row. */
export function itemAnswer(row: WorkflowEventRow): ItemAnswer {
  const { data } = row;
  const base = {
    runId: row.workflow_run_id,
    node: row.step_name,
    occurrence: field(z.string(), data.occurrence),
    at: row.created_at,
    via: field(recordSurfaceSchema, data.via),
  };
  if (row.event_type === 'wait_answered')
    return {
      kind: 'attention',
      ...base,
      answer: field(storedAttentionAnswerSchema, data.answer),
      by: field(storedAttentionAnswererSchema, data.by),
      byProof: field(attentionAnswererProofSchema, data.byProof),
      fromRun: field(attentionAnsweringRunSchema, data.fromRun),
    };
  return {
    kind: 'gate',
    ...base,
    decision: field(z.string(), data.decision),
    // Approve and respond record `comment`; reject records `reason`.
    text: field(z.string(), data.comment) ?? field(z.string(), data.reason),
  };
}

/** An answered or withdrawn ask as an entry of the item's answers; null while it is open or once replaced. */
function askAnswer({ id, runId, ask, closed }: StoredItemAsk): ItemAnswer | null {
  if (closed === null || closed.as === 'replaced') return null;
  const answer = closed.as === 'answered' ? closed.answer : null;
  return {
    kind: 'ask',
    runId,
    node: null,
    occurrence: null,
    at: closed.act.at,
    via: closed.act.via,
    ref: askItemRef(id),
    question: ask.question,
    ...(ask.name === undefined ? {} : { name: ask.name }),
    answer,
    chosen: answer === null ? null : (chosenAskOption(ask, answer) ?? null),
    withdrawn: answer === null,
    by: closed.act.by,
    byProof: closed.act.byProof,
    fromRun: closed.act.fromRun,
  };
}

/**
 * The answers and settled sets the item's asks hold: one entry per answered or withdrawn
 * ask, and one `asks_settled` per set whose asks all closed that way and all read, at its
 * last close. `unreadable` names the sets with a row that could not be read: any of those
 * rows may be an open ask, so the read cannot say the set settled.
 */
function askAnswers(asks: readonly StoredItemAsk[], unreadable: ReadonlySet<string>): ItemAnswer[] {
  const sets = new Map<string, StoredItemAsk[]>();
  for (const ask of asks) sets.set(ask.runId, [...(sets.get(ask.runId) ?? []), ask]);
  return [...sets].flatMap(([runId, set]) => {
    const closes = set.map(askAnswer).filter(answer => answer?.kind === 'ask');
    const [first] = closes;
    if (first === undefined || closes.length < set.length || unreadable.has(runId)) return closes;
    const answered = closes.filter(close => !close.withdrawn).length;
    const expired = closes.filter(({ answer, via }) =>
      isAttentionExpiry({ answer, answeredVia: via })
    ).length;
    const settled: ItemAnswer = {
      kind: 'asks_settled',
      runId,
      node: null,
      occurrence: null,
      at: closes.reduce(
        (last, close) => (Date.parse(close.at) > Date.parse(last) ? close.at : last),
        first.at
      ),
      via: null,
      answered,
      withdrawn: closes.length - answered,
      ...(expired === 0 ? {} : { expired }),
    };
    return [...closes, settled];
  });
}

/** The run event types that record an answer: to a question, or to an approval gate. */
export const ITEM_ANSWER_EVENT_TYPES = ['wait_answered', 'approval_received'] as const;

/** Why an answer read from a run event cannot be read: its answer or decision is missing. */
function unreadableAnswer(answer: ItemAnswer): string[] {
  if (answer.kind !== 'attention' && answer.kind !== 'gate') return [];
  const recorded = answer.kind === 'attention' ? answer.answer : answer.decision;
  if (recorded !== null) return [];
  const field = answer.kind === 'attention' ? 'answer' : 'decision';
  return [
    `the ${field} recorded at node '${answer.node ?? ''}' of run '${answer.runId}' cannot be read by this binary`,
  ];
}

/**
 * The ids of an item's run tree, from `readItemRuns` in `item-read`: its own runs, those
 * that could not be read among them, and every run below them. The runs whose events hold
 * the item's answers.
 */
export function itemRunTree(found: {
  runs: readonly { id: string }[];
  degraded: readonly { runId: string }[];
  descendantIds: readonly string[];
}): string[] {
  return [
    ...found.runs.map(run => run.id),
    ...found.degraded.map(report => report.runId),
    ...found.descendantIds,
  ];
}

/** Code-unit order, so the tie between runs does not depend on the locale. */
function byRunId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The rows an item's answers are built from. */
export interface ItemAnswerRows {
  /**
   * The `ITEM_ANSWER_EVENT_TYPES` rows of the item's run tree (`itemRunTree`). Each run's
   * rows in durable order; the runs in any order.
   */
  events: readonly WorkflowEventRow[];
  /** Every ruling on the item, in recording order. */
  rulings: readonly ItemRulingRead[];
  /** Every ask on the item, in the order they were left. */
  asks: readonly AttentionRead<StoredItemAsk>[];
}

/**
 * Every answer on the item, oldest first, so one that changes an earlier one is read last,
 * and why each entry that cannot be read cannot (`unreadable`, naming ids only, never
 * stored text). An unreadable ruling or ask has no entry; an answer whose recorded answer
 * or decision does not read keeps its entry, with the field null. Every writer recorded
 * those fields, so a null means the row cannot be read, not that it is older.
 *
 * One tie rule: on the same instant an event comes before a ruling, a ruling before an
 * ask; events of different runs go by run id, a run's own by its durable order; rulings
 * keep their recording order, and asks the item's order (last answer before its settle).
 */
export function itemAnswerTimeline(rows: ItemAnswerRows): {
  answers: ItemAnswer[];
  unreadable: string[];
} {
  const events = [...rows.events]
    .sort((a, b) => byRunId(a.workflow_run_id, b.workflow_run_id))
    .map(itemAnswer);
  const rulings = rows.rulings.flatMap(read => ('type' in read ? [] : [read]));
  const asks = splitAttentionRead(rows.asks);
  const unreadable = [
    ...events.flatMap(unreadableAnswer),
    ...rows.rulings.flatMap(read =>
      'type' in read ? [`ruling '${read.rulingId}' on the item cannot be read by this binary`] : []
    ),
    ...asks.degraded.map(
      report => `an ask run '${report.runId}' left on the item cannot be read by this binary`
    ),
  ];
  const answers = [
    ...events,
    ...rulings,
    ...askAnswers(asks.values, new Set(asks.degraded.map(report => report.runId))),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return { answers, unreadable };
}
