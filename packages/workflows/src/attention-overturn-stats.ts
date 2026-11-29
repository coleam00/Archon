/**
 * Answer overturn recording & overturn-rate statistics (#6028): typed payload for the
 * additive `answer_overturned` workflow event, and a pure aggregator computing per-answerer
 * and per-label-class overturn rates without any DDL change.
 */
import { z } from 'zod';
import {
  matchesAttentionLabels,
  type AttentionQueueScope,
  isInAttentionScope,
  type ProjectRef,
} from './attention-queue';
import { recordSurfaceSchema } from './schemas/record-surface';
import type { AttentionRead } from './schemas/attention-degraded';
import type { StoredItemAsk } from './schemas/item-ask';
import { attentionLabelsSchema, type AttentionLabels } from './schemas/wait-node';
import {
  attentionAnswererSchema,
  attentionAnsweringRunSchema,
  type AttentionAnswerer,
} from './schemas/workflow-run';

export const ANSWER_OVERTURNED_EVENT_TYPE = 'answer_overturned' as const;

export const answerOverturnedDataSchema = z.object({
  ref: z.string().min(1),
  targetRunId: z.string().min(1).optional(),
  occurrence: z.string().min(1).optional(),
  askId: z.string().min(1).optional(),
  originalAnswerer: attentionAnswererSchema.nullable(),
  labels: z.record(z.string(), z.string()),
  overturnedBy: attentionAnswererSchema.nullable(),
  via: recordSurfaceSchema.optional(),
  fromRun: attentionAnsweringRunSchema.nullable().optional(),
  reason: z.string().optional(),
});
export type AnswerOverturnedData = z.infer<typeof answerOverturnedDataSchema>;

export interface AttentionAnswerEventRow {
  runId: string;
  at: string;
  data: Record<string, unknown>;
}

export interface AttentionOutcomeEvents {
  waitAnswered: readonly AttentionAnswerEventRow[];
  askAnswered: readonly AttentionAnswerEventRow[];
  overturned: readonly AttentionAnswerEventRow[];
  attentionLabeled?: readonly AttentionAnswerEventRow[];
}

export interface OverturnCount {
  answered: number;
  overturned: number;
  overturnRate: number;
}

export type AnswererOverturnEntry = { answerer: AttentionAnswerer | null } & OverturnCount;
export type LabelOverturnEntry = { key: string; value: string } & OverturnCount;

export interface AttentionOverturnStats {
  totals: OverturnCount;
  byAnswerer: AnswererOverturnEntry[];
  byLabel: LabelOverturnEntry[];
}

export interface AnsweredAttentionRecord {
  key: string;
  project: ProjectRef | null;
  answeredAt: string;
  answerer: AttentionAnswerer | null;
  labels: Readonly<Record<string, string>>;
}

export interface OverturnQuery {
  scope?: AttentionQueueScope;
  labels?: Readonly<AttentionLabels>;
  since?: Date;
}

export interface IAttentionOverturnStore {
  listAnsweredItemAsks(): Promise<AttentionRead<StoredItemAsk>[]>;
  listAttentionOutcomeEvents(): Promise<AttentionOutcomeEvents>;
}

function answererKey(answerer: AttentionAnswerer | null): string {
  if (answerer === null) return 'none';
  return 'declared' in answerer ? `declared:${answerer.declared}` : `user:${answerer.userId}`;
}

/** Unique target key for an overturn event, matching either an ask or a wait occurrence. */
export function overturnTargetKey(
  runId: string,
  data: Pick<AnswerOverturnedData, 'ref' | 'targetRunId' | 'occurrence' | 'askId'>
): string {
  if (data.askId !== undefined) return `ask:${data.askId}`;
  if (data.occurrence !== undefined) return `wait:${data.targetRunId ?? runId}:${data.occurrence}`;
  return `ref:${data.ref}`;
}

function parseWaitStartLabels(data: Record<string, unknown>): Record<string, string> {
  const parsed = attentionLabelsSchema.safeParse(data.labels);
  return parsed.success ? parsed.data : {};
}

function parseAnswerer(value: unknown): AttentionAnswerer | null {
  const parsed = attentionAnswererSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function isNotAfter(eventAt: string | undefined, answeredAt: string | undefined): boolean {
  if (eventAt === undefined || answeredAt === undefined) return true;
  const eventMs = Date.parse(eventAt);
  const answeredMs = Date.parse(answeredAt);
  if (Number.isFinite(eventMs) && Number.isFinite(answeredMs)) return eventMs <= answeredMs;
  return eventAt <= answeredAt;
}

/**
 * Reconstruct the effective labels on a `wait: attention` pause at the time it was
 * answered by folding `attention_labeled` (`set`/`unset`) events onto `wait_started`
 * labels up to the answer event.
 */
export function foldWaitLabelsAtAnswer(input: {
  waitStartData?: Record<string, unknown>;
  labeledEvents: readonly { at?: string; data: Record<string, unknown> }[];
  answeredAt?: string;
  fallbackLabels?: Record<string, string>;
}): Record<string, string> {
  if (input.waitStartData === undefined && input.labeledEvents.length === 0) {
    return { ...(input.fallbackLabels ?? {}) };
  }
  const labels = input.waitStartData
    ? parseWaitStartLabels(input.waitStartData)
    : { ...(input.fallbackLabels ?? {}) };
  for (const event of orderedLabeledEvents(input.labeledEvents, input.answeredAt)) {
    applyLabeledEvent(labels, event);
  }
  return labels;
}

function orderedLabeledEvents(
  events: readonly { at?: string; data: Record<string, unknown> }[],
  answeredAt: string | undefined
): { at?: string; data: Record<string, unknown> }[] {
  return events
    .filter(event => isNotAfter(event.at, answeredAt))
    .map((event, index) => ({ event, index }))
    .sort((a, b) => {
      const revA = typeof a.event.data.revision === 'number' ? a.event.data.revision : undefined;
      const revB = typeof b.event.data.revision === 'number' ? b.event.data.revision : undefined;
      if (revA !== undefined && revB !== undefined && revA !== revB) return revA - revB;
      return a.index - b.index;
    })
    .map(({ event }) => event);
}

function applyLabeledEvent(
  labels: Record<string, string>,
  event: { data: Record<string, unknown> }
): void {
  const parsedSet = attentionLabelsSchema.safeParse(event.data.set);
  if (parsedSet.success) Object.assign(labels, parsedSet.data);
  if (Array.isArray(event.data.unset)) {
    for (const key of event.data.unset) {
      if (typeof key === 'string') delete labels[key];
    }
  }
}

function indexByRunOccurrence(
  rows: readonly { runId: string; data: Record<string, unknown> }[]
): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const occ = typeof row.data.occurrence === 'string' ? row.data.occurrence : undefined;
    if (occ !== undefined) map.set(`${row.runId}\u0000${occ}`, row.data);
  }
  return map;
}

function indexLabeledEvents(
  rows: readonly AttentionAnswerEventRow[]
): Map<string, AttentionAnswerEventRow[]> {
  const map = new Map<string, AttentionAnswerEventRow[]>();
  for (const row of rows) {
    const occ = typeof row.data.occurrence === 'string' ? row.data.occurrence : undefined;
    if (occ === undefined) continue;
    const key = `${row.runId}\u0000${occ}`;
    const list = map.get(key);
    if (list === undefined) map.set(key, [row]);
    else list.push(row);
  }
  return map;
}

function putAnsweredAskRecords(
  records: Map<string, AnsweredAttentionRecord>,
  answeredAsks: readonly StoredItemAsk[],
  projectOfRun: (runId: string) => ProjectRef | null
): void {
  for (const ask of answeredAsks) {
    if (ask.closed?.as !== 'answered') continue;
    const key = `ask:${ask.id}`;
    records.set(key, {
      key,
      project: projectOfRun(ask.runId),
      answeredAt: ask.closed.act.at,
      answerer: ask.closed.act.by,
      labels: {},
    });
  }
}

/**
 * Pure aggregator building `AnsweredAttentionRecord` items from `wait_started`,
 * `attention_labeled`, `wait_answered`, answered `StoredItemAsk` rows, and `ask_answered`
 * events, paired with `answer_overturned` events.
 */
export function collectAnsweredRecords(input: {
  waitStarts: readonly { runId: string; data: Record<string, unknown> }[];
  waitAnswered: readonly AttentionAnswerEventRow[];
  attentionLabeled?: readonly AttentionAnswerEventRow[];
  answeredAsks: readonly StoredItemAsk[];
  askAnswered: readonly AttentionAnswerEventRow[];
  projectOfRun: (runId: string) => ProjectRef | null;
}): AnsweredAttentionRecord[] {
  const waitStartData = indexByRunOccurrence(input.waitStarts);
  const labeledByOcc = indexLabeledEvents(input.attentionLabeled ?? []);
  const records = new Map<string, AnsweredAttentionRecord>();
  for (const row of input.waitAnswered) {
    const occ = typeof row.data.occurrence === 'string' ? row.data.occurrence : undefined;
    if (occ === undefined) continue;
    const occKey = `${row.runId}\u0000${occ}`;
    const key = `wait:${row.runId}:${occ}`;
    records.set(key, {
      key,
      project: input.projectOfRun(row.runId),
      answeredAt: row.at,
      answerer: parseAnswerer(row.data.by),
      labels: foldWaitLabelsAtAnswer({
        waitStartData: waitStartData.get(occKey),
        labeledEvents: labeledByOcc.get(occKey) ?? [],
        answeredAt: row.at,
      }),
    });
  }
  putAnsweredAskRecords(records, input.answeredAsks, input.projectOfRun);
  for (const row of input.askAnswered) {
    const askId = typeof row.data.ask === 'string' ? row.data.ask : undefined;
    if (askId === undefined || records.has(`ask:${askId}`)) continue;
    records.set(`ask:${askId}`, {
      key: `ask:${askId}`,
      project: input.projectOfRun(row.runId),
      answeredAt: row.at,
      answerer: parseAnswerer(row.data.by),
      labels: {},
    });
  }
  return [...records.values()];
}

function overturnedKeySet(
  overturns: readonly { runId: string; data: Record<string, unknown> }[]
): Set<string> {
  const keys = new Set<string>();
  for (const event of overturns) {
    const parsed = answerOverturnedDataSchema.safeParse(event.data);
    if (parsed.success) keys.add(overturnTargetKey(event.runId, parsed.data));
  }
  return keys;
}

function filterAnsweredRecords(
  answered: readonly AnsweredAttentionRecord[],
  query: OverturnQuery
): AnsweredAttentionRecord[] {
  const sinceMs = query.since?.getTime();
  const labelsFilter = query.labels ?? {};
  const scope = query.scope ?? { kind: 'all' };
  return answered.filter(record => {
    if (!isInAttentionScope(record.project, scope)) return false;
    if (!matchesAttentionLabels({ labels: record.labels }, labelsFilter)) return false;
    if (sinceMs === undefined) return true;
    const ms = Date.parse(record.answeredAt);
    return Number.isFinite(ms) && ms >= sinceMs;
  });
}

function withOverturnRate<T extends { answered: number; overturned: number }>(
  entry: T
): T & OverturnCount {
  return {
    ...entry,
    overturnRate: entry.answered === 0 ? 0 : entry.overturned / entry.answered,
  };
}

/**
 * Pure computation of overturn counts and rates per answerer and per label class (`key=value`).
 * Each distinct answered item counts at most once as overturned, so duplicate overturn events
 * never push `overturnRate` above 1.
 */
export function computeAttentionOverturnRates(
  answered: readonly AnsweredAttentionRecord[],
  overturns: readonly { runId: string; data: Record<string, unknown> }[],
  query: OverturnQuery = {}
): AttentionOverturnStats {
  const overturnedKeys = overturnedKeySet(overturns);
  const filtered = filterAnsweredRecords(answered, query);
  const answererMap = new Map<
    string,
    { answerer: AttentionAnswerer | null; answered: number; overturned: number }
  >();
  const labelMap = new Map<
    string,
    { key: string; value: string; answered: number; overturned: number }
  >();
  let totalOverturned = 0;
  for (const record of filtered) {
    const hit = overturnedKeys.has(record.key) ? 1 : 0;
    totalOverturned += hit;
    const aKey = answererKey(record.answerer);
    const aEntry = answererMap.get(aKey) ?? {
      answerer: record.answerer,
      answered: 0,
      overturned: 0,
    };
    aEntry.answered += 1;
    aEntry.overturned += hit;
    answererMap.set(aKey, aEntry);
    for (const [k, v] of Object.entries(record.labels)) {
      const lKey = `${k}\u0000${v}`;
      const lEntry = labelMap.get(lKey) ?? { key: k, value: v, answered: 0, overturned: 0 };
      lEntry.answered += 1;
      lEntry.overturned += hit;
      labelMap.set(lKey, lEntry);
    }
  }
  return {
    totals: withOverturnRate({ answered: filtered.length, overturned: totalOverturned }),
    byAnswerer: [...answererMap.values()]
      .map(withOverturnRate)
      .sort(
        (a, b) =>
          b.overturned - a.overturned ||
          b.answered - a.answered ||
          answererKey(a.answerer).localeCompare(answererKey(b.answerer))
      ),
    byLabel: [...labelMap.values()]
      .map(withOverturnRate)
      .sort(
        (a, b) =>
          b.overturned - a.overturned ||
          b.answered - a.answered ||
          a.key.localeCompare(b.key) ||
          a.value.localeCompare(b.value)
      ),
  };
}
