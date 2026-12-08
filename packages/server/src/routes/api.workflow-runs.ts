import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { dirname } from 'path';
import { getRunArtifactsDirForRoot, resolveRunStorageRoot } from '@archon/paths';
import * as codebaseDb from '@archon/core/db/codebases';
import * as conversationDb from '@archon/core/db/conversations';
import * as workflowDb from '@archon/core/db/workflows';
import * as workflowEventDb from '@archon/core/db/workflow-events';
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import { readOpenWorkRuns } from '@archon/core/operations/open-work';
import { observeRunOwner } from '@archon/core/services/run-attention-watch';
import { createWorkflowHostStore } from '@archon/core/workflows/sql-host';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { readWindowItemOfRun } from '@archon/workflows/item-read';
import { CONTINUATION_MODES, readContinuationMode } from '@archon/workflows/schemas/run-metadata';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { readRunUsageReport } from '@archon/workflows/run-usage-read';
import { nodeCostScope } from '@archon/workflows/node-record-serialization';
import { readWorkflowSourceState } from '@archon/workflows/schemas/run-metadata';
import {
  buildLoopRounds,
  buildRunNodeStates,
  getTerminalRecord,
} from '@archon/workflows/terminal-record';
import { resolveWebUserId } from './api-request-auth';
import { registerRunRecordsRoute } from './api.run-records';
import { apiError, getLog, jsonError, openApiRouteRegistrar } from './api-route-kit';
import { toApiDashboardWorkflowRun, toApiWorkflowRun } from './api-serializers';
import { readDashboardRunProgress } from './dashboard-run-progress';
import {
  dashboardRunsQuerySchema,
  providerEventsQuerySchema,
  providerEventsResponseSchema,
  workflowRunByWorkerResponseSchema,
  workflowRunDetailSchema,
  workflowRunListResponseSchema,
  workflowRunStatusSchema,
  workflowRunsQuerySchema,
} from './schemas/workflow.schemas';
import { dashboardRunsResponseSchema } from './schemas/dashboard-runs.schemas';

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
    500: jsonError('Server error'),
  },
});

const getWorkflowRunByWorkerRoute = createRoute({
  method: 'get',
  path: '/api/workflows/runs/by-worker/{platformId}',
  tags: ['Workflows'],
  summary: 'Look up a workflow run by its worker conversation platform ID',
  request: { params: z.object({ platformId: z.string() }) },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunByWorkerResponseSchema } },
      description: 'Workflow run',
    },
    404: jsonError('Not found'),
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
 * artifact kinds come from the same root the artifacts route reads, so a run with no
 * resolvable storage root gets none of them rather than a guessed path.
 */
async function runKnownPaths(
  run: Pick<WorkflowRun, 'id' | 'working_path' | 'output_root' | 'codebase_id' | 'metadata'>
): Promise<KnownPath[]> {
  const paths: KnownPath[] = [];
  if (run.working_path) paths.push({ kind: 'worktree', path: run.working_path });
  const codebase = run.codebase_id ? await codebaseDb.getCodebase(run.codebase_id) : null;
  const root = resolveRunStorageRoot(run, codebase);
  if (root !== null) {
    const artifacts = getRunArtifactsDirForRoot(root, run.id);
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

export function registerDashboardRunsRoute(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/dashboard/runs - Enriched workflow runs for Command Center
  // Supports server-side search, status/date filtering, and offset pagination.
  registerOpenApiRoute(getDashboardRunsRoute, async c => {
    try {
      const rawStatus = c.req.query('status');
      const validStatuses = workflowRunStatusSchema.options;
      type DashboardRunStatus = (typeof validStatuses)[number];
      const status: DashboardRunStatus | undefined =
        rawStatus && (validStatuses as readonly string[]).includes(rawStatus)
          ? (rawStatus as DashboardRunStatus)
          : undefined;
      const codebaseId = c.req.query('codebaseId') ?? undefined;
      const search = c.req.query('search')?.trim() || undefined;
      const after = c.req.query('after') ?? undefined;
      const before = c.req.query('before') ?? undefined;
      const limitRaw = Number(c.req.query('limit'));
      const limit = Number.isNaN(limitRaw) ? 50 : Math.min(Math.max(1, limitRaw), 200);
      const offsetRaw = Number(c.req.query('offset'));
      const offset = Number.isNaN(offsetRaw) ? 0 : Math.max(0, offsetRaw);

      const result = await workflowDb.listDashboardRuns({
        status,
        codebaseId,
        search,
        after,
        before,
        limit,
        offset,
      });
      const store = createWorkflowStore();
      const progress = await readDashboardRunProgress(result.runs);
      return c.json({
        ...result,
        runs: await Promise.all(
          result.runs.map(async run => ({
            ...toApiDashboardWorkflowRun(
              run,
              await observeRunOwner(store, run),
              progress.get(run.id) ?? null
            ),
            start_origin: run.start_origin,
          }))
        ),
      });
    } catch (error) {
      getLog().error({ err: error }, 'list_dashboard_runs_failed');
      return apiError(c, 500, 'Failed to list dashboard runs');
    }
  });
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

export function registerWorkflowRunReadRoutes(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/workflows/runs - List workflow runs
  registerOpenApiRoute(listWorkflowRunsRoute, async c => {
    try {
      const conversationId = c.req.query('conversationId') ?? undefined;
      const rawStatus = c.req.query('status');
      const validStatuses = workflowRunStatusSchema.options;
      type WorkflowRunStatus = (typeof validStatuses)[number];
      const status: WorkflowRunStatus | undefined =
        rawStatus && (validStatuses as readonly string[]).includes(rawStatus)
          ? (rawStatus as WorkflowRunStatus)
          : undefined;
      const codebaseId = c.req.query('codebaseId') ?? undefined;
      const limitRaw = Number(c.req.query('limit'));
      const limit = Number.isNaN(limitRaw) ? 50 : Math.min(Math.max(1, limitRaw), 200);
      // Non-enforcing "mine" filter: an anonymous request is not narrowed.
      // Default visibility stays open (everyone sees everyone's runs).
      const mine = c.req.query('mine') === 'true';
      const userId = mine ? await resolveWebUserId(c) : undefined;

      // Open-work inbox (#2747): failed runs with no adopter/successor or holding item end.
      // Mutually exclusive with the other filters by contract; the inbox wins when combined.
      if (c.req.query('open') === 'true') {
        const openRuns = await readOpenWorkRuns(createWorkflowStore(), { codebaseId, limit });
        return c.json({ runs: openRuns.map(toApiWorkflowRun) });
      }

      const runs = await workflowDb.listWorkflowRuns({
        conversationId,
        status,
        limit,
        codebaseId,
        userId,
      });
      return c.json({ runs: runs.map(toApiWorkflowRun) });
    } catch (error) {
      getLog().error({ err: error }, 'list_workflow_runs_failed');
      return apiError(c, 500, 'Failed to list workflow runs');
    }
  });

  // GET /api/workflows/runs/by-worker/:platformId - Look up run by worker conversation
  // Must be registered before :runId to avoid "by-worker" matching as a runId
  registerOpenApiRoute(getWorkflowRunByWorkerRoute, async c => {
    try {
      const platformId = c.req.param('platformId') ?? '';
      const run = await workflowDb.getWorkflowRunByWorkerPlatformId(platformId);
      if (!run) {
        return apiError(c, 404, 'No workflow run found for this worker');
      }
      return c.json({ run: toApiWorkflowRun(run) });
    } catch (error) {
      getLog().error({ err: error }, 'workflow_run_by_worker_lookup_failed');
      return apiError(c, 500, 'Failed to look up workflow run');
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
      const store = createWorkflowStore();
      const adoptingRuns = await workflowDb.findAdoptingRuns(runId);
      // The page shows the item's questions and waits, not its spend.
      const currentItem = await readWindowItemOfRun(
        attentionQueueSource(createWorkflowStore(), createWorkflowHostStore().isolation),
        run.id
      );
      const adoptedBy = adoptingRuns
        .filter(
          adopter =>
            run.codebase_id !== null &&
            adopter.codebase_id === run.codebase_id &&
            readContinuationMode(adopter.metadata) !== CONTINUATION_MODES.supersede
        )
        .sort((left, right) => left.started_at.getTime() - right.started_at.getTime())
        .map(adopter => adopter.id);
      return c.json({
        run: {
          ...toApiWorkflowRun(run),
          platform_type: platformType,
          worker_platform_id: workerPlatformId,
          parent_platform_id: parentPlatformId,
          conversation_platform_id: conversationPlatformId ?? null,
          owner_observation: await observeRunOwner(store, run),
          terminal_record: terminalRecord,
          continued_from_run_id: await readContinuedFromRunId(run),
          current_item:
            currentItem === null
              ? null
              : {
                  questions: currentItem.questions.flatMap(question =>
                    question.kind === 'attention' || question.kind === 'awaiting_response'
                      ? [{ message: question.message }]
                      : []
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
          usage: await readRunUsageReport(store, run),
          // The console reads node state from here and keeps no fold of its own. It is the
          // engine fold over the stored events, not the terminal record's saved copy: a
          // record saved under an older rule keeps what that rule said.
          nodes: buildRunNodeStates(run, events),
          ...(loopRounds.length > 0 ? { loop_rounds: loopRounds } : {}),
          known_paths: await runKnownPaths(run),
        },
        // The console renders each cost's scope from here and keeps no copy of the rule.
        events: events.map(event =>
          typeof event.data.cost_usd === 'number'
            ? { ...event, cost_scope: nodeCostScope(event.data) }
            : event
        ),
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
      const events = await createWorkflowStore().listProviderEvents(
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
