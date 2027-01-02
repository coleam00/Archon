import {
  answeredPauseContinuation,
  continuablePause,
  overduePause,
  isAttentionQueueRow,
  continuableSourceRelease,
  isResumableRunStatus,
  isScheduledWorkflowResume,
  LIVE_WORKFLOW_STATUSES,
  pendingScheduledResume,
  pendingWorkflowWaitDeadline,
  workflowRunStatusSchema,
  workflowWaitDue,
  type WorkflowRun,
} from '../schemas/workflow-run';
import { isTerminalRunStatus } from '../schemas/run-status';
import type { IWorkflowStore, MetricRecordRow } from '../store';
import type { WorkflowEventRow } from '../schemas/workflow-event';
import type { DashboardWorkflowRun, ListedWorkflowRun } from '../schemas/workflow-run-listing';
import { namedOutcomeOf, runSaysFailed } from '../run-ended-list';
import { DAG_RESUME_EVENT_TYPES, foldDagResumeSnapshot } from '../dag-resume-snapshot';
import { readProviderEventRows } from '../provider-event-reader';
import type { TransactionView } from './transaction-view';
import { isOutcomeUnknownRun } from '../unknown-outcome';
import { readContinuationRetryAt } from '../schemas/continuation-retry';
import { readContinuationGiveUp } from '../schemas/continuation-give-up';

type TransactionReads = Pick<
  TransactionView,
  | 'listDueWorkflowContinuations'
  | 'getWorkflowRun'
  | 'getWorkflowRunsByIds'
  | 'getWorkflowRunItemIds'
  | 'getWorkflowRunForAttention'
  | 'getWorkflowRunStatus'
  | 'listWorkflowEvents'
  | 'listEventsForRuns'
  | 'listUsageHistories'
  | 'listMetricRecords'
  | 'listWaitStarts'
  | 'listWorkflowNoticeRows'
  | 'getDagResumeSnapshot'
  | 'findChildRuns'
  | 'getRunAncestry'
  | 'findWorkflowRunsByIdPrefix'
  | 'findAdoptingRuns'
  | 'listAttentionQueueRows'
  | 'listUnfinishedRuns'
  | 'listStoppedItemRuns'
  | 'listWorkflowRuns'
  | 'listEndedRuns'
  | 'getCodebase'
  | 'getCodebaseEnvVars'
  | 'listProviderEvents'
>;

/** Not `toLowerCase()`: it folds letters SQLite's `lower()` leaves, and the stores would differ. */
const foldAsciiCase = (text: string): string =>
  text.replace(/[A-Z]+/g, letters => letters.toLowerCase());

/** A run's events, only `types` when given; filtered before the clone, so an unread row costs no copy. */
export const listRunEvents = (
  events: WorkflowEventRow[],
  id: string,
  types?: readonly string[]
): WorkflowEventRow[] =>
  structuredClone(
    events.filter(
      event =>
        event.workflow_run_id === id && (types === undefined || types.includes(event.event_type))
    )
  );

export const newestFirst = (rows: WorkflowRun[]): WorkflowRun[] =>
  rows.sort((a, b) => b.started_at.getTime() - a.started_at.getTime());

/** A run's latest start: when it began or was last resumed. */
const lastStart = (run: WorkflowRun): number =>
  Math.max(run.started_at.getTime(), run.active_phase_started_at?.getTime() ?? -Infinity);

/**
 * When a run ended, however long ago it started: how old it is for the old-run sweep
 * (`runDeleteOld`) and run-file retention, and what the ended-run list's window is about. Every
 * terminal write records `completed_at` and a resume clears it, so an ended run's `completed_at`
 * is never before its latest start; a run with none (one that has not ended, or an older
 * writer's) is measured from its latest start. The database store states the same rule in SQL
 * (`runEndedAt` in `@archon/core`); the store conformance case 'cleanup ages %s runs by when
 * they ended, and older writers by their latest start' holds the two together.
 */
export const endedAt = (run: WorkflowRun): number => run.completed_at?.getTime() ?? lastStart(run);

/** A run `cancelResumableRunsForConversation(conversationId)` cancels. */
export const isConversationResetTarget = (run: WorkflowRun, conversationId: string): boolean =>
  (run.conversation_id === conversationId || run.parent_conversation_id === conversationId) &&
  isResumableRunStatus(run.status);

// An answered attention wait has no time of its own; it sorts after every timed continuation.
// An unanswered one is timed by its deadline.
function continuationTime(run: WorkflowRun): number {
  const retry = readContinuationRetryAt(run.metadata);
  const wait = pendingWorkflowWaitDeadline(run);
  const pause = continuablePause(run);
  const schedule = run.metadata.scheduled_resume;
  const at =
    retry !== undefined
      ? retry
      : wait
        ? wait.resumeAt
        : pause?.answered === false
          ? pause.deadlineAt
          : run.status === 'failed' && isScheduledWorkflowResume(schedule)
            ? schedule.resumeAt
            : undefined;
  return at === undefined ? Number.POSITIVE_INFINITY : Date.parse(at);
}

/** `structured_output.metrics` when present and not null, matching the SQL stores' predicate. */
function readMetrics(event: WorkflowEventRow): unknown {
  const structured = event.data.structured_output;
  if (typeof structured !== 'object' || structured === null) return undefined;
  return (structured as { metrics?: unknown }).metrics ?? undefined;
}

const holdsMetric = (metrics: unknown, name: string): boolean =>
  Array.isArray(metrics) &&
  metrics.some((entry: { name?: unknown } | null) => entry?.name === name);

/** `structured_output.metric_dimensions`, when the output has one. */
function readMetricDimensions(event: WorkflowEventRow): Pick<MetricRecordRow, 'metricDimensions'> {
  const structured = event.data.structured_output as { metric_dimensions?: unknown };
  return structured.metric_dimensions === undefined
    ? {}
    : { metricDimensions: structuredClone(structured.metric_dimensions) };
}

/** A run as the joined reads list it, with what this store does not hold as null. */
export async function joinedRun(
  run: WorkflowRun,
  getCodebase: IWorkflowStore['getCodebase']
): Promise<DashboardWorkflowRun> {
  const codebase = run.codebase_id ? await getCodebase(run.codebase_id) : null;
  return {
    ...structuredClone(run),
    codebase_name: codebase?.name ?? null,
    // This store holds no items, so no run in it is on one.
    item_key: null,
    item_title: null,
    platform_type: null,
    worker_platform_id: null,
    parent_platform_id: null,
    active_nodes: [],
    queued_nodes: [],
  };
}

/** The read side of a transaction view: queries over the transaction's runs and events. */
export function createTransactionReads(
  runs: Map<string, WorkflowRun>,
  events: WorkflowEventRow[],
  getCodebase: IWorkflowStore['getCodebase']
): TransactionReads {
  const listEvents = (id: string, types?: readonly string[]): WorkflowEventRow[] =>
    listRunEvents(events, id, types);
  const dashboardRun = (run: WorkflowRun): Promise<DashboardWorkflowRun> =>
    joinedRun(run, getCodebase);
  const namedRuns = (ids?: readonly string[]): WorkflowRun[] =>
    [...runs.values()].filter(run => ids?.includes(run.id) ?? true);
  return {
    // Every one: the store leaves out those kept from their slot before it takes a page.
    listDueWorkflowContinuations: async now =>
      structuredClone(
        [...runs.values()]
          .filter(run => {
            const retry = readContinuationRetryAt(run.metadata);
            if (retry !== undefined && Date.parse(retry) > now.getTime()) return false;
            if (readContinuationGiveUp(run.metadata)?.reason === 'checkout_gone') return false;
            const wait = pendingWorkflowWaitDeadline(run);
            if (wait) return workflowWaitDue(wait, now.getTime());
            if (
              answeredPauseContinuation(run) ||
              overduePause(run, now) ||
              continuableSourceRelease(run)
            )
              return true;
            const scheduled = pendingScheduledResume(run);
            return scheduled !== undefined && Date.parse(scheduled.resumeAt) <= now.getTime();
          })
          .sort((a, b) => {
            const [x, y] = [continuationTime(a), continuationTime(b)];
            return x === y ? 0 : x < y ? -1 : 1;
          })
      ),
    getWorkflowRun: async id => structuredClone(runs.get(id) ?? null),
    getWorkflowRunsByIds: async ids =>
      structuredClone([...new Set(ids)].flatMap(id => runs.get(id) ?? [])),
    // This store holds no items, so no run belongs to one.
    getWorkflowRunItemIds: async () => [],
    getWorkflowRunForAttention: async id => structuredClone(runs.get(id) ?? null),
    getWorkflowRunStatus: async id => runs.get(id)?.status ?? null,
    listWorkflowEvents: async (id, options) =>
      listEvents(id).filter(event => !options?.excludeEventTypes?.includes(event.event_type)),
    listEventsForRuns: async (ids, types) => new Map(ids.map(id => [id, listEvents(id, types)])),
    // File-store event data is always a parsed object, so the general read returns it as stored.
    listUsageHistories: async (ids, types) => new Map(ids.map(id => [id, listEvents(id, types)])),
    listWaitStarts: async ({ kind, codebaseId }) =>
      events
        .filter(event => event.event_type === 'wait_started' && event.data.kind === kind)
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
        .flatMap(event => {
          const run = runs.get(event.workflow_run_id);
          if (!run || (codebaseId !== undefined && run.codebase_id !== codebaseId)) return [];
          return [
            {
              runId: run.id,
              workflowName: run.workflow_name,
              codebaseId: run.codebase_id,
              startedAt: event.created_at,
              data: structuredClone(event.data),
            },
          ];
        }),
    listWorkflowNoticeRows: async () =>
      events
        .filter(event => event.event_type === 'workflow_notice' && runs.has(event.workflow_run_id))
        // A run's own notices of one moment keep the order it emitted them in.
        .sort(
          (a, b) =>
            a.created_at.localeCompare(b.created_at) ||
            (a.event_order ?? 0) - (b.event_order ?? 0) ||
            a.id.localeCompare(b.id)
        )
        .map(event => ({
          runId: event.workflow_run_id,
          at: event.created_at,
          data: structuredClone(event.data),
        })),
    listMetricRecords: async ({ name } = {}) =>
      // event_order counts within one run's log here, so only time orders across runs.
      [...events]
        .sort(
          (a, b) =>
            a.created_at.localeCompare(b.created_at) ||
            (a.event_order ?? 0) - (b.event_order ?? 0) ||
            a.id.localeCompare(b.id)
        )
        .flatMap(event => {
          const run = runs.get(event.workflow_run_id);
          const metrics = readMetrics(event);
          if (
            metrics === undefined ||
            (name !== undefined && !holdsMetric(metrics, name)) ||
            event.event_type !== 'node_completed' ||
            event.step_name === null ||
            !run
          )
            return [];
          return [
            {
              eventId: event.id,
              runId: run.id,
              workflowName: run.workflow_name,
              codebaseId: run.codebase_id,
              nodeId: event.step_name,
              nodeType: typeof event.data.type === 'string' ? event.data.type : null,
              completedAt: event.created_at,
              metrics: structuredClone(metrics),
              ...readMetricDimensions(event),
            },
          ];
        }),
    getDagResumeSnapshot: async id =>
      foldDagResumeSnapshot(listEvents(id, DAG_RESUME_EVENT_TYPES), id),
    findChildRuns: async id =>
      structuredClone(
        [...runs.values()]
          .filter(run => run.parent_run_id === id)
          .sort((a, b) => a.started_at.getTime() - b.started_at.getTime())
      ),
    getRunAncestry: async (id): ReturnType<IWorkflowStore['getRunAncestry']> => {
      const ancestors: WorkflowRun[] = [];
      let parent = runs.get(id)?.parent_run_id;
      const seen = new Set([id]);
      while (parent && ancestors.length < 32 && !seen.has(parent)) {
        seen.add(parent);
        const run = runs.get(parent);
        if (!run) break;
        ancestors.push(structuredClone(run));
        parent = run.parent_run_id;
      }
      return ancestors;
    },
    findWorkflowRunsByIdPrefix: async (prefix, codebaseId) =>
      structuredClone(
        prefix.length > 0 && /^[0-9a-f-]+$/i.test(prefix)
          ? newestFirst(
              [...runs.values()].filter(
                run => run.id.startsWith(prefix.toLowerCase()) && run.codebase_id === codebaseId
              )
            )
          : []
      ),
    findAdoptingRuns: async id =>
      structuredClone(
        newestFirst([...runs.values()].filter(run => run.adopted_from_run_id === id))
      ),
    listAttentionQueueRows: async runIds =>
      structuredClone(newestFirst(namedRuns(runIds).filter(isAttentionQueueRow))),
    listUnfinishedRuns: async runIds =>
      structuredClone(
        newestFirst(
          namedRuns(runIds).filter(run => LIVE_WORKFLOW_STATUSES.includes(run.status))
        ).reverse()
      ),
    // This store holds no items, so the only runs that stop one are those whose outcome is
    // unknown, which are listed with no item until resumed or abandoned; a scope names them
    // by id, and has no item, and no dependency, whose last step it could add.
    listStoppedItemRuns: async scope =>
      structuredClone(
        [...runs.values()]
          .filter(run => isOutcomeUnknownRun(run) && (scope?.runs.includes(run.id) ?? true))
          // The id breaks a tie, so a scoped read, which loads runs in the scope's order,
          // orders them as the whole read does.
          .sort(
            (a, b) => a.started_at.getTime() - b.started_at.getTime() || a.id.localeCompare(b.id)
          )
      ),
    listWorkflowRuns: async (options): ReturnType<IWorkflowStore['listWorkflowRuns']> => {
      const parents =
        options?.parentRunIds === undefined ? undefined : new Set(options.parentRunIds);
      const excludedLeafStatuses = new Set(options?.excludeLeafStatuses);
      const nonLeaves = new Set(
        excludedLeafStatuses.size > 0 ? [...runs.values()].map(run => run.parent_run_id) : []
      );
      const search = foldAsciiCase(options?.search ?? '');
      const projectNames = new Map<string, string>();
      if (search !== '')
        for (const id of new Set([...runs.values()].flatMap(run => run.codebase_id ?? [])))
          projectNames.set(id, foldAsciiCase((await getCodebase(id))?.name ?? ''));
      const scoped = [...runs.values()].filter(
        run =>
          (!options?.codebaseId || run.codebase_id === options.codebaseId) &&
          (parents === undefined ||
            (run.parent_run_id !== null && parents.has(run.parent_run_id))) &&
          (!excludedLeafStatuses.has(run.status) || nonLeaves.has(run.id)) &&
          // This store holds no items, so there is no item key or title to search.
          (search === '' ||
            foldAsciiCase(run.workflow_name).includes(search) ||
            foldAsciiCase(run.user_message).includes(search) ||
            foldAsciiCase(run.id).startsWith(search) ||
            projectNames.get(run.codebase_id ?? '')?.includes(search)) &&
          (!options?.after || run.started_at >= options.after) &&
          (!options?.before || run.started_at < options.before) &&
          (!options?.endedAfter ||
            (isTerminalRunStatus(run.status) && endedAt(run) >= options.endedAfter.getTime()))
      );
      const counts = {
        all: scoped.length,
        running: 0,
        pending: 0,
        paused: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
      };
      for (const run of scoped) counts[workflowRunStatusSchema.parse(run.status)]++;
      const filtered = scoped.filter(
        run =>
          !options?.status ||
          (Array.isArray(options.status)
            ? options.status.includes(run.status)
            : run.status === options.status)
      );
      const listed: ListedWorkflowRun[] = [];
      for (const run of filtered
        .sort((a, b) => b.started_at.getTime() - a.started_at.getTime())
        .slice(options?.offset ?? 0, (options?.offset ?? 0) + (options?.limit ?? 50))) {
        // Receipts live in admission documents, outside this view; the store fills the origin.
        listed.push({ ...(await dashboardRun(run)), start_origin: null });
      }
      return { runs: listed, total: filtered.length, counts };
    },
    listEndedRuns: async ({ since, codebaseId, limit, ending }) => {
      const ended = [...runs.values()].filter(
        run =>
          (codebaseId === undefined || run.codebase_id === codebaseId) &&
          endedAt(run) >= since.getTime()
      );
      const named = new Map<string, number>();
      for (const run of ended) {
        const outcome = namedOutcomeOf(run);
        if (outcome !== null) named.set(outcome, (named.get(outcome) ?? 0) + 1);
      }
      const matching = ended
        .filter(run =>
          ending.kind === 'failed' ? runSaysFailed(run) : namedOutcomeOf(run) === ending.outcome
        )
        .sort((a, b) => endedAt(b) - endedAt(a) || (a.id < b.id ? -1 : 1));
      return {
        runs: await Promise.all(
          matching
            .slice(0, limit)
            .map(async run => ({ ...(await dashboardRun(run)), item_pull_request: null }))
        ),
        total: matching.length,
        namedOutcomes: [...named]
          .map(([outcome, count]) => ({ outcome, runs: count }))
          .sort((a, b) => b.runs - a.runs || (a.outcome < b.outcome ? -1 : 1)),
      };
    },
    getCodebase: getCodebase,
    getCodebaseEnvVars: async () => ({}),
    listProviderEvents: async (id, query = {}) =>
      readProviderEventRows(
        id,
        listEvents(id).filter(
          row => query.stepName === undefined || row.step_name === query.stepName
        ),
        query
      ),
  };
}
