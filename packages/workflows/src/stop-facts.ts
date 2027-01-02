/**
 * Reads what is shown beside a stop (`StopFacts`), for every stop of a list at once: the number of
 * store reads is the same however many stops there are. What else stopped and the causing run are
 * read apart, so one that fails costs its own part alone, which `unread` names.
 */
import { createLogger } from '@archon/paths/logger';
import { redactCredentialText } from '@archon/paths/credential-redaction';
import { canonicalValueText } from './output-ref';
import { readRefusedStartStops } from './refused-start-stops';
import { readFailureReasons } from './run-failure-reason';
import { endedAt, runSaysFailed } from './run-ended-list';
import { runFields } from './run-fields';
import type { ListedRunRow } from './run-list';
import {
  isAttentionDegraded,
  splitAttentionRead,
  type AttentionRead,
} from './schemas/attention-degraded';
import type { AttentionQueueItem } from './attention-queue-item';
import {
  readResourceStartOrigin,
  type ResourceStartRunMetadata,
  type StartCause,
} from './schemas/resource-start';
import { readRunSummary } from './schemas/returned-summary';
import type { CausingRun, StopFacts, StopNearby, StopsAround } from './schemas/stop-facts';
import { shortError, shortText } from './short-error';
import type { IWorkflowStore } from './store';
import { startKey, type StartRecord, type StopSpan } from './store/stop-marks';

/** How far before and after a stop others are listed beside it. */
const WINDOW_MS = 5 * 60_000;
/** How many of them it shows. */
const SHOWN = 5;
/** What an input value shows when it is long. */
const INPUT_ROOM = { start: 100, end: 100 };

export type StopFactsStore = Pick<
  IWorkflowStore,
  | 'listFailedRunMarks'
  | 'listRefusedStartMarks'
  | 'readStartRecords'
  | 'listRuns'
  | 'listEventsForRuns'
>;

/** What stopped: a run, or a start that was refused. */
export interface StopSubject {
  codebaseId: string | null;
  /** When it stopped; for a run that failed, its end is read instead. */
  at: string | null;
  runId: string | null;
  failed: boolean;
  /** The refused starts the stop shows itself: their causes are read, and none is listed beside it. */
  refused: readonly ResourceStartRunMetadata[];
}

/** An attention item that `facts` is shown on. */
type StopItem = Extract<AttentionQueueItem, { kind: 'stopped' | 'run_failed' | 'refused_start' }>;

/** The refused starts a stop, or a read of the run that left it, shows itself. */
export function refusalsShown({
  limit,
  refused = [],
  refusedStarts = [],
}: Pick<
  Extract<StopItem, { kind: 'stopped' }>,
  'limit' | 'refused' | 'refusedStarts'
>): ResourceStartRunMetadata[] {
  const atLimit =
    limit?.receiptId === undefined
      ? []
      : [{ receiptId: limit.receiptId, bindingId: limit.bindingId }];
  return [...atLimit, ...refused, ...refusedStarts];
}

function subjectOf(item: StopItem): StopSubject {
  const of = { codebaseId: item.project?.codebaseId ?? null, at: item.pausedAt };
  switch (item.kind) {
    case 'refused_start':
      return { ...of, runId: null, failed: false, refused: [item.start] };
    case 'run_failed':
      return { ...of, runId: item.failedIn.runId, failed: true, refused: [] };
    case 'stopped':
      return {
        ...of,
        runId: item.stoppedIn.runId,
        failed: item.failed !== undefined,
        refused: refusalsShown(item),
      };
  }
}

/** `items` with `facts` on each that stopped; the one place an attention read attaches them. */
export async function withStopFacts(
  store: StopFactsStore,
  items: readonly AttentionRead<StopItem>[]
): Promise<AttentionRead<StopItem>[]> {
  const stops = splitAttentionRead(items).values;
  const facts = await readStopFacts(store, stops.map(subjectOf));
  const byRef = new Map(stops.map((stop, index) => [stop.ref, facts[index]]));
  return items.map(item =>
    isAttentionDegraded(item) ? item : { ...item, facts: byRef.get(item.ref) }
  );
}

/** What is beside each of `subjects`, in their order. Never throws: `unread` names what failed. */
export async function readStopFacts(
  store: StopFactsStore,
  subjects: readonly StopSubject[]
): Promise<StopFacts[]> {
  if (subjects.length === 0) return [];
  // Both parts need the stopped runs: when one ended, and the start it came from.
  const runs = await attempt('runs', () =>
    readRuns(
      store,
      subjects.flatMap(({ runId }) => runId ?? [])
    )
  );
  const around = runs && (await attempt('around', () => readAround(store, subjects, runs)));
  const causes = runs && (await attempt('causedBy', () => readCauses(store, subjects, runs)));
  return subjects.map((_, index) => ({
    around: around?.[index] ?? null,
    causedBy: causes?.[index] ?? null,
    unread: [
      ...(around === undefined ? (['around'] as const) : []),
      ...(causes === undefined ? (['causedBy'] as const) : []),
    ],
  }));
}

/**
 * What is beside the one stop `subject` reads. A subject that does not read leaves both parts
 * unread. Never throws.
 */
export async function readStopFactsOf(
  store: StopFactsStore,
  subject: () => Promise<StopSubject>
): Promise<StopFacts> {
  const stop = await attempt('subject', subject);
  const [facts] = stop === undefined ? [] : await readStopFacts(store, [stop]);
  return facts ?? { around: null, causedBy: null, unread: ['around', 'causedBy'] };
}

/** What `read` gives, or undefined when it fails: the stop is shown, and says what did not read. */
async function attempt<T>(part: string, read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    createLogger('workflow.stop_facts').warn(
      { err: error as Error, part },
      'workflow.stop_facts_unread'
    );
    return undefined;
  }
}

/** The runs `ids` name that read, by id. */
async function readRuns(
  store: Pick<StopFactsStore, 'listRuns'>,
  ids: readonly string[]
): Promise<Map<string, ListedRunRow>> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return new Map();
  const read = await store.listRuns({ ids: wanted });
  return new Map(read.flatMap(({ run }) => (isAttentionDegraded(run) ? [] : [[run.id, run]])));
}

/** Why each of `runs` that failed did, in attention's words, masked. */
async function readErrors(
  store: Pick<StopFactsStore, 'listEventsForRuns'>,
  runs: Iterable<ListedRunRow>
): Promise<(runId: string) => string | null> {
  const reasons = await readFailureReasons(store, [...runs].filter(runSaysFailed));
  return runId => {
    const error = reasons.get(runId)?.[0];
    return error === undefined ? null : redactCredentialText(error);
  };
}

// --- What else stopped around then ---

/** One that stopped, before anything but its time is read. */
type Mark = { key: string; codebaseId: string | null; time: number } & (
  | { runId: string }
  | { start: Awaited<ReturnType<StopFactsStore['listRefusedStartMarks']>>[number] }
);

interface Window extends StopSpan {
  codebaseId: string;
  time: number;
}

/** The window around a stop, in the whole seconds every store compares times in. */
function windowOf(subject: StopSubject, run: ListedRunRow | undefined): Window | null {
  const time = subject.failed && run !== undefined ? endedAt(run) : Date.parse(subject.at ?? '');
  if (subject.codebaseId === null || Number.isNaN(time)) return null;
  return {
    codebaseId: subject.codebaseId,
    time,
    from: new Date(Math.floor((time - WINDOW_MS) / 1000) * 1000),
    to: new Date(Math.ceil((time + WINDOW_MS) / 1000) * 1000),
  };
}

/** `windows` joined where they overlap, so a burst of stops reads each of them once. */
function joined(windows: readonly Window[]): StopSpan[] {
  const spans: StopSpan[] = [];
  const last = new Map<string, StopSpan>();
  for (const { codebaseId, from, to } of [...windows].sort((a, b) => +a.from - +b.from)) {
    const open = last.get(codebaseId);
    if (open !== undefined && from <= open.to) {
      if (to > open.to) open.to = to;
      continue;
    }
    const span = { codebaseId, from, to };
    spans.push(span);
    last.set(codebaseId, span);
  }
  return spans;
}

async function readAround(
  store: StopFactsStore,
  subjects: readonly StopSubject[],
  runs: ReadonlyMap<string, ListedRunRow>
): Promise<(StopsAround | null)[]> {
  const windows = subjects.map(subject => windowOf(subject, runs.get(subject.runId ?? '')));
  const spans = joined(windows.filter(window => window !== null));
  if (spans.length === 0) return windows.map(() => null);
  const marks = await readMarks(store, spans);
  const chosen = windows.map((window, index) => {
    const subject = subjects[index];
    if (window === null || subject === undefined) return null;
    const own = new Set([...subject.refused.map(startKey), subject.runId]);
    const near = (marks.get(window.codebaseId) ?? []).filter(
      ({ key, time }) => time >= +window.from && time <= +window.to && !own.has(key)
    );
    const distance = ({ time }: Mark): number => Math.abs(time - window.time);
    const nearest = [...near].sort((a, b) => distance(a) - distance(b) || byTime(a, b));
    return { window, total: near.length, shown: nearest.slice(0, SHOWN).sort(byTime) };
  });
  const shown = await readNearby(
    store,
    chosen.flatMap(entry => entry?.shown ?? [])
  );
  return chosen.map(
    entry =>
      entry && {
        from: entry.window.from.toISOString(),
        to: entry.window.to.toISOString(),
        total: entry.total,
        stops: entry.shown.flatMap(({ key }) => shown.get(key) ?? []),
      }
  );
}

const byTime = (a: Mark, b: Mark): number => a.time - b.time || (a.key < b.key ? -1 : 1);

/** Everything that stopped in `spans`, by project. */
async function readMarks(
  store: StopFactsStore,
  spans: readonly StopSpan[]
): Promise<Map<string, Mark[]>> {
  const failed = await store.listFailedRunMarks(spans);
  const refused = await store.listRefusedStartMarks(spans);
  const marks: Mark[] = [
    ...failed.map(({ runId, codebaseId, at }) => ({
      key: runId,
      runId,
      codebaseId,
      time: Date.parse(at),
    })),
    ...refused.map(start => ({
      key: startKey(start),
      start,
      codebaseId: start.codebaseId,
      time: Date.parse(start.at),
    })),
  ];
  const byProject = new Map<string, Mark[]>();
  for (const mark of marks) {
    const inProject = byProject.get(mark.codebaseId ?? '');
    if (inProject === undefined) byProject.set(mark.codebaseId ?? '', [mark]);
    else inProject.push(mark);
  }
  return byProject;
}

/** What each of `marks` was and why it stopped, by key; one that does not read keeps its place. */
async function readNearby(
  store: StopFactsStore,
  marks: readonly Mark[]
): Promise<Map<string, StopNearby>> {
  const each = [...new Map(marks.map(mark => [mark.key, mark])).values()];
  const runs = await readRuns(
    store,
    each.flatMap(mark => ('runId' in mark ? [mark.runId] : []))
  );
  const errorOf = await readErrors(store, runs.values());
  const nearby = new Map<string, StopNearby>();
  for (const mark of each) {
    if (!('runId' in mark)) continue;
    const run = runs.get(mark.runId);
    nearby.set(mark.key, {
      kind: 'run_failed',
      runId: mark.runId,
      workflow: run?.workflow_name ?? null,
      item: run?.item_key ?? null,
      at: new Date(mark.time).toISOString(),
      error: errorOf(mark.runId),
    });
  }
  const starts = each.flatMap(mark => ('start' in mark ? [mark.start] : []));
  for (const stop of await readRefusedStartStops(store, starts)) nearby.set(startKey(stop), stop);
  return nearby;
}

// --- The run that caused it ---

/** A cause of a start that is a run. */
type RunCause = Extract<StartCause, { runId: string }>;

async function readCauses(
  store: StopFactsStore,
  subjects: readonly StopSubject[],
  runs: ReadonlyMap<string, ListedRunRow>
): Promise<CausingRun[][]> {
  const starts = subjects.map(({ runId, refused }) => ({
    runId,
    ofRun: readResourceStartOrigin(runs.get(runId ?? '')?.metadata),
    refused,
  }));
  const wanted = new Map(
    starts
      .flatMap(({ ofRun, refused }) => (ofRun ? [ofRun, ...refused] : refused))
      .map(start => [startKey(start), start])
  );
  if (wanted.size === 0) return subjects.map(() => []);
  const records = new Map(
    (await store.readStartRecords([...wanted.values()])).map(record => [startKey(record), record])
  );
  const causing = await readRuns(
    store,
    [...records.values()].flatMap(({ cause }) => (isRunCause(cause) ? [cause.runId] : []))
  );
  const errorOf = await readErrors(store, causing.values());
  const causeOf = (start: ResourceStartRunMetadata | undefined): CausingRun[] => {
    const record = start && records.get(startKey(start));
    if (!record || !isRunCause(record.cause)) return [];
    const run = causing.get(record.cause.runId);
    return [causingRun(record.cause, record, run, run ? errorOf(run.id) : null)];
  };
  return starts.map(({ runId, ofRun, refused }) => [
    ...causeOf(ofRun).map(cause => ({ ...cause, start: null })),
    // The stop says itself that a restart of its run was refused.
    ...refused.flatMap(causeOf).filter(({ how, runId: by }) => how !== 'restart' || by !== runId),
  ]);
}

const isRunCause = (cause: StartCause | null): cause is RunCause =>
  cause !== null && 'runId' in cause;

function causingRun(
  cause: RunCause,
  { startId, receiptId, bindingId, workflow, inputs }: StartRecord,
  run: ListedRunRow | undefined,
  error: string | null
): CausingRun {
  const summary = run && readRunSummary(run.metadata);
  return {
    start: { startId, receiptId, bindingId, workflow },
    how: cause.kind,
    ...(cause.kind === 'run_fired' && cause.node !== null ? { node: cause.node } : {}),
    runId: cause.runId,
    workflow: run?.workflow_name ?? null,
    status: run?.status ?? null,
    outcome: run ? runFields(run).outcome : null,
    error,
    // Masked before it is cut, so no part of a secret survives the cut.
    summary: summary == null ? null : shortError(redactCredentialText(summary)),
    inputs:
      inputs &&
      Object.entries(inputs).map(([name, value]) => ({
        name,
        value: shortText(redactCredentialText(canonicalValueText(value)), INPUT_ROOM),
      })),
  };
}
