/**
 * Record an operator's overturn of a previously answered ask or attention wait (#6028),
 * and read overturn-rate statistics across runs. Overturns append `'answer_overturned'` to
 * the owning run's event stream and NEVER mutate `closed_as` or `metadata.wait`.
 */
import { askIdOfRef, isItemWithoutRunRef } from '@archon/workflows/attention-item-refs';
import {
  ANSWER_OVERTURNED_EVENT_TYPE,
  answerOverturnedDataSchema,
  collectAnsweredRecords,
  computeAttentionOverturnRates,
  foldWaitLabelsAtAnswer,
  overturnTargetKey,
  type AnswerOverturnedData,
  type AttentionOverturnStats,
  type OverturnQuery,
} from '@archon/workflows/attention-overturn-stats';
import { runProject, type CodebaseCache } from '@archon/workflows/attention-queue';
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import {
  attentionAnswererSchema,
  pausedAttentionWait,
  type AttentionAnswerer,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { itemAct } from './item-act';
import { RunActionForbiddenError, type RunActor } from './run-authorization';
import type { WorkflowOperations } from './workflow-operations';

export interface OverturnAttentionDeps {
  store: Pick<
    IWorkflowStore,
    'getItemAsk' | 'getWorkflowRun' | 'listEventsForRuns' | 'persistWorkflowEvent'
  >;
  operations: Pick<WorkflowOperations, 'assertRunActionAllowed'>;
}

export type OverturnAttentionResult =
  | { kind: 'not_found' }
  | { kind: 'unknown' }
  | { kind: 'not_answered'; state: string }
  | {
      kind: 'overturned' | 'unchanged';
      ref: string;
      targetRunId: string;
      data: AnswerOverturnedData;
    };

async function allowOverturn(
  deps: OverturnAttentionDeps,
  run: WorkflowRun,
  actor: RunActor
): Promise<boolean> {
  try {
    await deps.operations.assertRunActionAllowed(run, actor, 'respond');
    return true;
  } catch (error) {
    if (error instanceof RunActionForbiddenError) return false;
    throw error;
  }
}

async function existingOverturn(
  store: OverturnAttentionDeps['store'],
  runId: string,
  targetKey: string
): Promise<AnswerOverturnedData | undefined> {
  const events =
    (await store.listEventsForRuns([runId], [ANSWER_OVERTURNED_EVENT_TYPE])).get(runId) ?? [];
  for (const event of events) {
    const parsed = answerOverturnedDataSchema.safeParse(event.data);
    if (parsed.success && overturnTargetKey(runId, parsed.data) === targetKey) return parsed.data;
  }
  return undefined;
}

function parseAnswerer(value: unknown): AttentionAnswerer | null {
  const parsed = attentionAnswererSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

async function overturnAsk(
  deps: OverturnAttentionDeps,
  ref: string,
  askId: string,
  reason: string | undefined,
  actor: RunActor,
  via: RecordSurface
): Promise<OverturnAttentionResult> {
  const ask = await deps.store.getItemAsk(askId);
  if (ask === null) return { kind: 'not_found' };
  const run = await deps.store.getWorkflowRun(ask.runId);
  if (run === null) return { kind: 'not_found' };
  if (!(await allowOverturn(deps, run, actor))) return { kind: 'unknown' };
  if (ask.closed?.as !== 'answered') {
    return { kind: 'not_answered', state: ask.closed?.as ?? 'open' };
  }
  const existing = await existingOverturn(deps.store, ask.runId, `ask:${ask.id}`);
  if (existing !== undefined) {
    return { kind: 'unchanged', ref, targetRunId: ask.runId, data: existing };
  }
  const act = await itemAct(deps.store, actor, via);
  const data: AnswerOverturnedData = {
    ref,
    targetRunId: ask.runId,
    askId: ask.id,
    originalAnswerer: ask.closed.act.by,
    labels: {},
    overturnedBy: act.by,
    via: act.via,
    ...(act.fromRun === null ? {} : { fromRun: act.fromRun }),
    ...(reason === undefined || reason.trim() === '' ? {} : { reason }),
  };
  await deps.store.persistWorkflowEvent({
    workflow_run_id: ask.runId,
    event_type: ANSWER_OVERTURNED_EVENT_TYPE,
    data,
  });
  return { kind: 'overturned', ref, targetRunId: ask.runId, data };
}

function parseRunOccurrenceRef(ref: string): { runId: string; occurrence: string } | undefined {
  const sep = ref.indexOf(':');
  if (sep <= 0 || sep === ref.length - 1) return undefined;
  return { runId: ref.slice(0, sep), occurrence: ref.slice(sep + 1) };
}

type WaitOverturnContext =
  | { kind: 'not_found' }
  | { kind: 'not_answered'; state: string }
  | {
      kind: 'answered';
      originalAnswerer: AttentionAnswerer | null;
      labels: Record<string, string>;
      stepName?: string;
    };

function resolveWaitOverturnContext(
  run: WorkflowRun,
  events: readonly {
    event_type: string;
    step_name?: string | null;
    created_at?: string;
    data: Record<string, unknown>;
  }[],
  occurrence: string
): WaitOverturnContext {
  const waitStarted = events.find(
    event => event.event_type === 'wait_started' && event.data.occurrence === occurrence
  );
  const waitAnsweredIndex = events.findIndex(
    event => event.event_type === 'wait_answered' && event.data.occurrence === occurrence
  );
  const waitAnswered = waitAnsweredIndex >= 0 ? events[waitAnsweredIndex] : undefined;
  const pausedWait = pausedAttentionWait(run);
  const rowMatches = pausedWait?.pauseId === occurrence;
  const rowAnswered = rowMatches && pausedWait.answer !== undefined;
  if (waitAnswered === undefined && !rowAnswered) {
    return waitStarted !== undefined || rowMatches
      ? { kind: 'not_answered', state: 'open' }
      : { kind: 'not_found' };
  }
  const eventsBeforeAnswer = waitAnsweredIndex >= 0 ? events.slice(0, waitAnsweredIndex) : events;
  const labeledEvents = eventsBeforeAnswer
    .filter(
      event => event.event_type === 'attention_labeled' && event.data.occurrence === occurrence
    )
    .map(event => ({ at: event.created_at, data: event.data }));
  return {
    kind: 'answered',
    originalAnswerer: waitAnswered
      ? parseAnswerer(waitAnswered.data.by)
      : (pausedWait?.answeredBy ?? null),
    labels: foldWaitLabelsAtAnswer({
      waitStartData: waitStarted?.data,
      labeledEvents,
      answeredAt: waitAnswered?.created_at,
      fallbackLabels: pausedWait?.labels,
    }),
    ...(waitAnswered?.step_name ? { stepName: waitAnswered.step_name } : {}),
  };
}

async function overturnWait(
  deps: OverturnAttentionDeps,
  ref: string,
  reason: string | undefined,
  actor: RunActor,
  via: RecordSurface
): Promise<OverturnAttentionResult> {
  const parsed = parseRunOccurrenceRef(ref);
  if (parsed === undefined) return { kind: 'not_found' };
  const { runId, occurrence } = parsed;
  const run = await deps.store.getWorkflowRun(runId);
  if (run === null || !(await allowOverturn(deps, run, actor))) return { kind: 'unknown' };

  const eventMap = await deps.store.listEventsForRuns(
    [runId],
    ['wait_started', 'attention_labeled', 'wait_answered', ANSWER_OVERTURNED_EVENT_TYPE]
  );
  const ctx = resolveWaitOverturnContext(run, eventMap.get(runId) ?? [], occurrence);
  if (ctx.kind !== 'answered') return ctx;

  const existing = await existingOverturn(deps.store, runId, `wait:${runId}:${occurrence}`);
  if (existing !== undefined) {
    return { kind: 'unchanged', ref, targetRunId: runId, data: existing };
  }

  const act = await itemAct(deps.store, actor, via);
  const trimmedReason = reason?.trim();
  const data: AnswerOverturnedData = {
    ref,
    targetRunId: runId,
    occurrence,
    originalAnswerer: ctx.originalAnswerer,
    labels: ctx.labels,
    overturnedBy: act.by,
    via: act.via,
    ...(act.fromRun === null ? {} : { fromRun: act.fromRun }),
    ...(trimmedReason ? { reason } : {}),
  };
  await deps.store.persistWorkflowEvent({
    workflow_run_id: runId,
    event_type: ANSWER_OVERTURNED_EVENT_TYPE,
    ...(ctx.stepName ? { step_name: ctx.stepName } : {}),
    data,
  });
  return { kind: 'overturned', ref, targetRunId: runId, data };
}

/**
 * Record an overturn of a previously answered ask (`ask:<id>`) or attention wait
 * (`<runId>:<occurrence>`). Never mutates `closed_as` or `metadata.wait`.
 */
export async function overturnAttentionAnswer(
  deps: OverturnAttentionDeps,
  request: { ref: string; reason?: string },
  actor: RunActor,
  via: RecordSurface
): Promise<OverturnAttentionResult> {
  const askId = askIdOfRef(request.ref);
  if (askId !== undefined) return overturnAsk(deps, request.ref, askId, request.reason, actor, via);
  if (isItemWithoutRunRef(request.ref)) return { kind: 'not_answered', state: 'takes_no_answer' };
  return overturnWait(deps, request.ref, request.reason, actor, via);
}

export type OverturnStatsStore = Pick<
  IWorkflowStore,
  | 'listAttentionWaitStarts'
  | 'listAnsweredItemAsks'
  | 'listAttentionOutcomeEvents'
  | 'getWorkflowRunsByIds'
  | 'getCodebase'
>;

/** Read persisted answer and overturn records and aggregate per-answerer and per-label rates. */
export async function readAttentionOverturnStats(
  store: OverturnStatsStore,
  query: OverturnQuery = {}
): Promise<AttentionOverturnStats> {
  const [waitStarts, rawAsks, outcomes] = await Promise.all([
    store.listAttentionWaitStarts(),
    store.listAnsweredItemAsks(),
    store.listAttentionOutcomeEvents(),
  ]);
  const answeredAsks = splitAttentionRead(rawAsks).values;
  const runIds = [
    ...new Set([
      ...outcomes.waitAnswered.map(row => row.runId),
      ...outcomes.askAnswered.map(row => row.runId),
      ...answeredAsks.map(ask => ask.runId),
    ]),
  ];
  const runs = runIds.length === 0 ? [] : await store.getWorkflowRunsByIds(runIds);
  const runMap = new Map(runs.map(run => [run.id, run]));
  const codebases: CodebaseCache = new Map();
  const projectMap = new Map<string, Awaited<ReturnType<typeof runProject>>>();
  for (const run of runs) {
    projectMap.set(run.id, await runProject({ store }, run, codebases));
  }
  const answered = collectAnsweredRecords({
    waitStarts,
    waitAnswered: outcomes.waitAnswered,
    attentionLabeled: outcomes.attentionLabeled,
    answeredAsks,
    askAnswered: outcomes.askAnswered,
    projectOfRun: runId => {
      const cached = projectMap.get(runId);
      if (cached !== undefined) return cached;
      return runMap.has(runId) ? null : null;
    },
  });
  return computeAttentionOverturnRates(answered, outcomes.overturned, query);
}
