import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { dirname } from 'path';
import { resolveRunArtifactsDir } from '@archon/paths/run-artifacts';
import * as codebaseDb from '@archon/core/db/codebases';
import * as conversationDb from '@archon/core/db/conversations';
import * as workflowDb from '@archon/core/db/workflows';
import * as workflowEventDb from '@archon/core/db/workflow-events';
import {
  attentionQueueSource,
  readAwaitingExecution,
} from '@archon/core/operations/attention-queue';
import { readOpenRuns } from '@archon/core/operations/open-work';
import { observeRunOwner } from '@archon/core/services/run-attention-watch';
import { listedStartsSchema, readListedStarts } from '@archon/core/workflows/listed-starts';
import {
  readContinuingRuns,
  readNeedsOf,
  readRunStopFacts,
  readSubRuns,
} from '@archon/core/workflows/run-facts';
import type { RunAttentionQueueItem } from '@archon/workflows/attention-queue';
import { withLoadRefusal } from '@archon/workflows/captured-workflow-load';
import { readFailedResume } from '@archon/workflows/failed-run-resume';
import {
  failureClosed,
  readFailedRunWayOn,
  refusedResume,
  type RefusedResume,
} from '@archon/workflows/failed-run-way-on';
import { launchError } from '@archon/workflows/run-failure-reason';
import { readWindowItemOfRun } from '@archon/workflows/item-read';
import { messagesLeftByRunEnd } from '@archon/workflows/operator-message';
import { CONTINUATION_MODES, readContinuationMode } from '@archon/workflows/schemas/run-metadata';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import type { FailedResumeRefusal, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { RunOwnerObservation } from '@archon/workflows/schemas/workflow-run-listing';
import {
  readOpenRestarts,
  reportRunRepair,
  type ReportedRunRepair,
} from '@archon/workflows/schemas/start-acceptance';
import { startOriginWithText } from '@archon/workflows/schemas/start-origin-text';
import { readRunUsageReport } from '@archon/workflows/run-usage-read';
import { readWorkflowSourceState } from '@archon/workflows/schemas/run-metadata';
import {
  buildLoopRounds,
  buildRunNodeStates,
  getTerminalRecord,
} from '@archon/workflows/terminal-record';
import { stopFactsLines } from '@archon/workflows/stop-facts-text';
import type { SubRun } from '@archon/workflows/sub-runs';
import type { RouteStores } from '../services/route-stores';
import { resolveWebUserId } from './api-request-auth';
import { registerRunRecordsRoute } from './api.run-records';
import {
  apiError,
  getLog,
  getValidatedQuery,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import {
  toApiDashboardWorkflowRunSummary,
  toApiWorkflowEvent,
  toApiWorkflowRun,
  toApiWorkflowRunSummary,
} from './api-serializers';
import { readDashboardRunProgress } from './dashboard-run-progress';
import {
  dashboardRunsQuerySchema,
  providerEventsQuerySchema,
  providerEventsResponseSchema,
  workflowRunDetailSchema,
  workflowRunListResponseSchema,
  workflowRunsQuerySchema,
} from './schemas/workflow.schemas';
import {
  dashboardRunsResponseSchema,
  dashboardStartsQuerySchema,
} from './schemas/dashboard-runs.schemas';

const getDashboardRunsRoute = createRoute({
  method: 'get',
  path: '/api/dashboard/runs',
  tags: ['Workflows'],
  summary: 'List enriched workflow runs for the Command Center dashboard',
  request: { query: dashboardRunsQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: dashboardRunsResponseSchema } },
      description: 'OK',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const getDashboardStartsRoute = createRoute({
  method: 'get',
  path: '/api/dashboard/starts',
  tags: ['Workflows'],
  summary: 'List the starts that have no run yet, and the refused ones nothing ended',
  description:
    'Where each start stands, as `runGet` and `archon start inspect` read it. `waiting` is whole on every page; `limit` and `offset` page `refused`. A start keeps its id when it becomes a run, which `GET /api/dashboard/runs` then lists.',
  request: { query: dashboardStartsQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: listedStartsSchema } },
      description: 'OK',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const listWorkflowRunsRoute = createRoute({
  method: 'get',
  path: '/api/workflows/runs',
  tags: ['Workflows'],
  summary: 'List workflow runs',
  request: { query: workflowRunsQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunListResponseSchema } },
      description: 'OK',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const getWorkflowRunRoute = createRoute({
  method: 'get',
  path: '/api/workflows/runs/{runId}',
  tags: ['Workflows'],
  summary: 'Get workflow run details with events',
  request: { params: z.object({ runId: z.string() }) },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunDetailSchema } },
      description: 'Workflow run detail',
    },
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const getProviderEventsRoute = createRoute({
  method: 'get',
  path: '/api/workflows/runs/{runId}/provider-events',
  tags: ['Workflows'],
  summary: "List a run's provider events",
  description:
    "Every event the run's providers streamed (text, thinking, tool calls with output, warnings, MCP status, compaction, subtasks, hooks, state), as the engine recorded them. Grouped by node; each node's in emission order. Rows written before the engine recorded envelopes come back translated, with a null attemptId.",
  request: { params: z.object({ runId: z.string() }), query: providerEventsQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: providerEventsResponseSchema } },
      description: 'Provider events',
    },
    400: jsonError('Invalid cursor'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

type KnownPath = z.infer<typeof workflowRunDetailSchema>['run']['known_paths'][number];

/**
 * The directories a run's record names, each from the helper that owns its layout. The
 * artifact kinds come from the directory the artifacts routes read, so a run whose output
 * location is unknown gets none of them rather than a guessed path.
 */
async function runKnownPaths(
  run: Pick<WorkflowRun, 'id' | 'working_path' | 'output_root' | 'codebase_id' | 'metadata'>
): Promise<KnownPath[]> {
  const paths: KnownPath[] = [];
  if (run.working_path) paths.push({ kind: 'worktree', path: run.working_path });
  const codebase = run.codebase_id ? await codebaseDb.getCodebase(run.codebase_id) : null;
  const artifacts = resolveRunArtifactsDir(run, codebase);
  if (artifacts !== null) {
    paths.push(
      { kind: 'run_artifacts', path: artifacts },
      { kind: 'artifact_runs', path: dirname(artifacts) }
    );
  }
  const source = readWorkflowSourceState(run.metadata);
  if (source.kind === 'recorded') {
    paths.push({ kind: 'workflow_source', path: source.record.root });
  }
  return paths;
}

/** `readAwaitingExecution` for a run of any status: only a pending one costs the read. */
const pendingExecution = async (
  store: RouteStores['store'],
  run: WorkflowRun
): ReturnType<typeof readAwaitingExecution> =>
  run.status === 'pending' ? readAwaitingExecution(store, run) : null;

export function registerDashboardRunsRoute(
  app: OpenAPIHono,
  { store, records }: Pick<RouteStores, 'store' | 'records'>
): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/dashboard/runs - Enriched workflow runs for Command Center
  // Supports server-side search, status/date filtering, and offset pagination.
  registerOpenApiRoute(getDashboardRunsRoute, async c => {
    try {
      const { search, ...filters } = getValidatedQuery(c, dashboardRunsQuerySchema);
      const result = await workflowDb.listDashboardRuns({
        ...filters,
        search: search?.trim() || undefined,
      });
      const progress = await readDashboardRunProgress(result.runs);
      return c.json({
        ...result,
        runs: await Promise.all(
          result.runs.map(async run => ({
            ...toApiDashboardWorkflowRunSummary(
              run,
              await observeRunOwner(store, run),
              progress.get(run.id) ?? null
            ),
            start_origin: run.start_origin === null ? null : startOriginWithText(run.start_origin),
            awaiting_execution: await pendingExecution(store, run),
            launch_error: launchError(run),
          }))
        ),
      });
    } catch (error) {
      getLog().error({ err: error }, 'list_dashboard_runs_failed');
      return apiError(c, 500, 'Failed to list dashboard runs');
    }
  });

  // GET /api/dashboard/starts - The starts the run list cannot show: they have no run
  registerOpenApiRoute(getDashboardStartsRoute, async c => {
    try {
      const { search, ...query } = getValidatedQuery(c, dashboardStartsQuerySchema);
      return c.json(
        await readListedStarts(
          { store, codebases: records.codebases },
          { ...query, search: search?.trim() || undefined }
        )
      );
    } catch (error) {
      getLog().error({ err: error }, 'list_dashboard_starts_failed');
      return apiError(c, 500, 'Failed to list starts');
    }
  });
}

/**
 * What one failed run's read says over the run row: `resume_refusal` as attention decides it, from
 * its events and sub-runs too, what does its work again now, what a refused one says of itself,
 * that nothing is left to do, and what is beside it. A list serves what the row says, without these reads per run.
 */
async function failedRunFields(
  store: RouteStores['store'],
  run: WorkflowRun,
  events: readonly WorkflowEventRow[]
): Promise<{
  resume_refusal?: FailedResumeRefusal | null;
  repair: ReportedRunRepair | null;
  refused_resume: RefusedResume | null;
  failure_closed: string | null;
  stop_facts_lines: string[];
}> {
  if (run.status !== 'failed')
    return { repair: null, refused_resume: null, failure_closed: null, stop_facts_lines: [] };
  const resume = await readFailedResume(store, run, events);
  const wayOn = await readFailedRunWayOn(store, run, resume);
  const repair = wayOn?.repair ?? null;
  const facts = await readRunStopFacts(store, run);
  return {
    resume_refusal: resume.resumeRefusal,
    repair: repair === null ? null : reportRunRepair(repair),
    refused_resume: refusedResume(run.id, wayOn, { page: true }),
    failure_closed: failureClosed(wayOn),
    stop_facts_lines: stopFactsLines(facts ?? undefined, {
      project: { codebaseId: run.codebase_id },
    }),
  };
}

async function readContinuedFromRunId(run: WorkflowRun): Promise<string | null> {
  if (
    run.codebase_id === null ||
    run.adopted_from_run_id === null ||
    readContinuationMode(run.metadata) === CONTINUATION_MODES.supersede
  )
    return null;
  const predecessor = await workflowDb.getWorkflowRun(run.adopted_from_run_id);
  return predecessor?.codebase_id === run.codebase_id ? predecessor.id : null;
}

/** The attention items `run` itself holds. It throws when they could not all be read. */
async function readAttentionItems(
  { store, records }: Pick<RouteStores, 'store' | 'records'>,
  run: WorkflowRun,
  owner: RunOwnerObservation | null
): Promise<readonly RunAttentionQueueItem[]> {
  const { items, unread } = await readNeedsOf(store, records.isolation, run, owner);
  // The sub-runs under it are not part of the answer.
  if (unread?.what === 'attention') throw unread.error;
  return items;
}

/** The runs `run` started; null when they do not read, which does not cost the run its page. */
async function readSubRunsOrNull(
  store: RouteStores['store'],
  run: WorkflowRun
): Promise<SubRun[] | null> {
  try {
    return await readSubRuns(store, run);
  } catch (error) {
    getLog().warn({ err: error, runId: run.id }, 'workflow_run_sub_runs_unread');
    return null;
  }
}

export function registerWorkflowRunReadRoutes(
  app: OpenAPIHono,
  { store, records }: Pick<RouteStores, 'store' | 'records'>
): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/workflows/runs - List workflow runs
  registerOpenApiRoute(listWorkflowRunsRoute, async c => {
    try {
      const { conversationId, status, codebaseId, limit, mine, open } = getValidatedQuery(
        c,
        workflowRunsQuerySchema
      );
      // Non-enforcing "mine" filter: an anonymous request is not narrowed.
      // Default visibility stays open (everyone sees everyone's runs).
      const userId = mine === 'true' ? await resolveWebUserId(c) : undefined;

      // Open-work inbox (#2747): failed runs with no adopter/successor or holding item end.
      // Mutually exclusive with the other filters by contract; the inbox wins when combined.
      if (open === 'true') {
        const openRuns = await readOpenRuns(store, { codebaseId, limit });
        return c.json({ runs: openRuns.map(toApiWorkflowRunSummary) });
      }

      const runs = await workflowDb.listWorkflowRuns({
        conversationId,
        status,
        limit,
        codebaseId,
        userId,
      });
      return c.json({ runs: runs.map(toApiWorkflowRunSummary) });
    } catch (error) {
      getLog().error({ err: error }, 'list_workflow_runs_failed');
      return apiError(c, 500, 'Failed to list workflow runs');
    }
  });

  // Before :runId, so "records" does not match as a runId.
  registerRunRecordsRoute(app);

  // GET /api/workflows/runs/:runId - Get run details with events
  registerOpenApiRoute(getWorkflowRunRoute, async c => {
    try {
      const runId = c.req.param('runId') ?? '';
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) {
        return apiError(c, 404, 'Workflow run not found');
      }
      // Provider events are served by their own route, per node; a long run has
      // thousands and they would dominate this payload.
      // A row whose data is not JSON is what the usage report exists to explain: the read
      // goes on without events and the report answers with unknown coverage. A storage
      // failure is not that, and stays a failed read. The class is module-private, so its
      // fixed name is what identifies it here.
      let events: Awaited<ReturnType<typeof workflowEventDb.listWorkflowEvents>>;
      try {
        events = await workflowEventDb.listWorkflowEvents(runId, {
          excludeEventTypes: workflowEventDb.PROVIDER_EVENT_ROW_TYPES,
        });
      } catch (error) {
        if ((error as Error).name !== 'UnreadableEventDataError') throw error;
        getLog().warn({ err: error, runId }, 'workflow_run_events_unreadable');
        events = [];
      }

      // Look up the run's conversation platform ID.
      // For web runs (parent_conversation_id set): conversation_id is the worker conversation → set worker_platform_id
      // For CLI runs (no parent): conversation_id is the single conversation → set conversation_platform_id only
      let workerPlatformId: string | undefined;
      let conversationPlatformId: string | undefined;
      let platformType: string | null = null;
      if (run.conversation_id) {
        const conv = await conversationDb.getConversationById(run.conversation_id);
        platformType = conv?.platform_type ?? null;
        if (run.parent_conversation_id) {
          // Web run: conversation_id points to the worker conversation
          workerPlatformId = conv?.platform_conversation_id;
        } else {
          // CLI run: conversation_id is the only conversation (no worker/parent split)
          conversationPlatformId = conv?.platform_conversation_id;
        }
      }

      // Look up parent conversation to get its platform_conversation_id for navigation
      let parentPlatformId: string | undefined;
      if (run.parent_conversation_id) {
        const parentConv = await conversationDb.getConversationById(run.parent_conversation_id);
        parentPlatformId = parentConv?.platform_conversation_id;
      }

      const terminalRecord = getTerminalRecord(run.status, events);
      const loopRounds = buildLoopRounds(run, events);
      const continuingRuns = await readContinuingRuns(store, run);
      // The page shows the item's questions and waits, not its spend.
      const currentItem = await readWindowItemOfRun(
        attentionQueueSource(store, records.isolation),
        run.id
      );
      // The page links only the runs of this project that adopted it, oldest first.
      const adoptedBy = continuingRuns
        .filter(
          adopter =>
            run.codebase_id !== null &&
            adopter.codebase_id === run.codebase_id &&
            readContinuationMode(adopter.metadata) !== CONTINUATION_MODES.supersede
        )
        .sort((left, right) => left.started_at.getTime() - right.started_at.getTime())
        .map(adopter => adopter.id);
      const owner = await observeRunOwner(store, run);
      const leftByRunEnd = messagesLeftByRunEnd(run, events);
      return c.json({
        run: {
          ...toApiWorkflowRun(await withLoadRefusal(run)),
          ...(await failedRunFields(store, run, events)),
          platform_type: platformType,
          worker_platform_id: workerPlatformId,
          parent_platform_id: parentPlatformId,
          conversation_platform_id: conversationPlatformId ?? null,
          owner_observation: owner,
          awaiting_execution: await pendingExecution(store, run),
          attention_items: await readAttentionItems({ store, records }, run, owner),
          terminal_record: terminalRecord,
          continued_from_run_id: await readContinuedFromRunId(run),
          current_item:
            currentItem === null
              ? null
              : {
                  questions: currentItem.questions.flatMap(question =>
                    question.kind === 'ask' ? [{ message: question.message }] : []
                  ),
                  waits: currentItem.waits.map(wait => ({
                    event: wait.event,
                    about: wait.about,
                    workflow: wait.workflow,
                    deadline: wait.deadline,
                    overdue: wait.overdue,
                  })),
                },
          adopted_by: adoptedBy,
          sub_runs: await readSubRunsOrNull(store, run),
          open_restart: (await readOpenRestarts(store, [run.id])).get(run.id),
          usage: await readRunUsageReport(store, run),
          // The console reads node state from here and keeps no fold of its own. It is the
          // engine fold over the stored events, not the terminal record's saved copy: a
          // record saved under an older rule keeps what that rule said.
          nodes: buildRunNodeStates(run, events),
          ...(loopRounds.length > 0 ? { loop_rounds: loopRounds } : {}),
          known_paths: await runKnownPaths(run),
        },
        events: events.map(event => toApiWorkflowEvent(event, leftByRunEnd)),
      });
    } catch (error) {
      getLog().error({ err: error }, 'get_workflow_run_failed');
      return apiError(c, 500, 'Failed to get workflow run');
    }
  });

  // GET /api/workflows/runs/:runId/provider-events - A run's provider events
  registerOpenApiRoute(getProviderEventsRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    const { step, attemptId, afterSeq } = (
      c.req as unknown as { valid(k: 'query'): z.infer<typeof providerEventsQuerySchema> }
    ).valid('query');
    try {
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) return apiError(c, 404, 'Workflow run not found');
      // Read through the engine's store seam, not the DB module.
      const events = await store.listProviderEvents(
        runId,
        step !== undefined && attemptId !== undefined && afterSeq !== undefined
          ? { stepName: step, after: { attemptId, seq: afterSeq } }
          : { stepName: step }
      );
      return c.json({ events });
    } catch (error) {
      getLog().error({ err: error, runId }, 'list_provider_events_failed');
      return apiError(c, 500, 'Failed to list provider events');
    }
  });
}
