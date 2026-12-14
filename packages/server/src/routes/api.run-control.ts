import type { Context } from 'hono';
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import * as workflowDb from '@archon/core/db/workflows';
import { requestEndTurn, type EndTurnRefusalReason } from '@archon/core/operations/end-turn';
import { RunActionForbiddenError } from '@archon/core/operations/run-authorization';
import {
  AbandonOwnerNotStoppedError,
  AbandonRefusedError,
  describeAbandonOwner,
  describeReleasedWorktrees,
  type WorkflowOperations,
} from '@archon/core/operations/workflow-operations';
import { signalWorkflowWaitRequestSchema } from '@archon/core/schemas/workflow-run';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { endTurnRequestSchema } from '@archon/workflows/end-turn-request';
import { installHasDistinctUsers } from '../auth';
import { authorizeConversation, resolveRunActor } from './api-request-auth';
import {
  apiError,
  getLog,
  getValidatedBody,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import {
  resetWorkflowNodeSessionsParamsSchema,
  resetWorkflowNodeSessionsQuerySchema,
  resetWorkflowNodeSessionsResponseSchema,
  workflowRunActionResponseSchema,
} from './schemas/workflow.schemas';

/** The route's answer to a refused end-turn request. */
function endTurnRefusal(c: Context, reason: EndTurnRefusalReason): Response {
  switch (reason) {
    case 'not_found':
      return apiError(c, 404, 'Workflow run not found');
    case 'nothing_stalled':
      return apiError(c, 400, 'Run has no stalled tools or background work to end');
    case 'unreadable_attention':
      return apiError(c, 409, 'Run attention is unreadable');
    case 'stalls_changed':
      return apiError(
        c,
        409,
        'The stalled tools changed since this request was prepared; review them and confirm again'
      );
    case 'not_running':
      return apiError(c, 409, 'Run is no longer running; no end-turn request was recorded');
  }
}

const signalWorkflowWaitRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/{runId}/signal',
  tags: ['Workflows'],
  summary:
    'Signal an external event awaited by a paused workflow run; use occurrence for an exact match',
  request: {
    params: z.object({ runId: z.string() }),
    body: {
      required: true,
      content: {
        'application/json': {
          schema: signalWorkflowWaitRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunActionResponseSchema } },
      description: 'Signal accepted; the scheduler will resume the workflow shortly',
    },
    400: jsonError('Run is not waiting on this event'),
    403: jsonError('Run action forbidden'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const requestEndTurnRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/{runId}/end-turn',
  tags: ['Workflows'],
  summary: 'Record a request to end stalled tool turns without cancelling the run',
  request: {
    params: z.object({ runId: z.string() }),
    body: {
      content: { 'application/json': { schema: endTurnRequestSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunActionResponseSchema } },
      description: 'End-turn request recorded',
    },
    400: jsonError('Run has no stalled tools or background work to end'),
    403: jsonError('Run action forbidden'),
    404: jsonError('Not found'),
    409: jsonError('The run stopped, its stalls changed, or its attention became unreadable'),
    500: jsonError('Server error'),
  },
});

const abandonWorkflowRunRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/{runId}/abandon',
  tags: ['Workflows'],
  summary: 'Abandon a workflow run (mark as cancelled)',
  request: { params: z.object({ runId: z.string() }) },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunActionResponseSchema } },
      description: 'Abandoned',
    },
    400: jsonError('Bad request'),
    403: jsonError('Run action forbidden'),
    404: jsonError('Not found'),
    409: jsonError('Abandonment or worktree release refused; inspect the reported reason'),
    500: jsonError('Server error'),
  },
});

const resetWorkflowNodeSessionsRoute = createRoute({
  method: 'delete',
  path: '/api/workflows/{name}/node-sessions',
  tags: ['Workflows'],
  summary:
    'Reset persisted per-node provider sessions for a workflow. Optional scope and node filters narrow the deletion.',
  request: {
    params: resetWorkflowNodeSessionsParamsSchema,
    query: resetWorkflowNodeSessionsQuerySchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: resetWorkflowNodeSessionsResponseSchema } },
      description: 'Sessions deleted (deleted count may be 0)',
    },
    400: jsonError('Bad request'),
    401: jsonError('Authentication required'),
    403: jsonError('All-scopes reset is unavailable while conversations are private'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
    503: jsonError('Identity backend unavailable'),
  },
});

export function registerRunControlRoutes(
  app: OpenAPIHono,
  operations: Pick<
    WorkflowOperations,
    'assertRunActionAllowed' | 'signalWorkflowWait' | 'abandonWorkflow'
  >
): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);
  const { assertRunActionAllowed, signalWorkflowWait, abandonWorkflow } = operations;
  // Ending a turn follows the cancel rule, but the refusal names what the caller asked for.
  const assertEndTurnAllowed = async (
    run: Parameters<WorkflowOperations['assertRunActionAllowed']>[0],
    actor: Parameters<WorkflowOperations['assertRunActionAllowed']>[1]
  ): Promise<void> => {
    try {
      await assertRunActionAllowed(run, actor, 'cancel');
    } catch (error) {
      if (error instanceof RunActionForbiddenError)
        throw new RunActionForbiddenError('cancel', run.user_id, 'end a stalled turn on');
      throw error;
    }
  };

  registerOpenApiRoute(signalWorkflowWaitRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    const request = getValidatedBody(c, signalWorkflowWaitRequestSchema);
    const { event } = request;
    try {
      const store = createWorkflowStore();
      const run = await store.getWorkflowRun(runId);
      if (!run) return apiError(c, 404, 'Workflow run not found');
      const { signaled } = await signalWorkflowWait(runId, request, await resolveRunActor(c));
      if (!signaled) {
        return apiError(c, 400, `Run is not waiting on event '${event}'`);
      }
      return c.json({
        success: true,
        message: `Signaled '${event}'. The workflow will resume shortly.`,
      });
    } catch (error) {
      if (error instanceof RunActionForbiddenError) return apiError(c, 403, error.message);
      getLog().error({ err: error, runId, event }, 'signal_workflow_wait_api_failed');
      return apiError(c, 500, 'Failed to signal workflow wait');
    }
  });

  registerOpenApiRoute(requestEndTurnRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    try {
      const request = getValidatedBody(c, endTurnRequestSchema);
      const store = createWorkflowStore();
      const run = await store.getWorkflowRun(runId);
      if (!run) return apiError(c, 404, 'Workflow run not found');
      await assertEndTurnAllowed(run, await resolveRunActor(c));
      const result = await requestEndTurn(store, runId, request.stalls);
      if (result.kind === 'refused') return endTurnRefusal(c, result.reason);
      return c.json({
        success: true,
        message: `Recorded an end-turn request for ${result.nodes.join(', ')}. A live owner ends the observed stall if it is still active.`,
      });
    } catch (error) {
      if (error instanceof RunActionForbiddenError) return apiError(c, 403, error.message);
      getLog().error({ err: error, runId }, 'api.workflow_run_end_turn_failed');
      return apiError(c, 500, 'Failed to record end-turn request');
    }
  });

  // POST /api/workflows/runs/:runId/abandon - Abandon a workflow run
  registerOpenApiRoute(abandonWorkflowRunRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    try {
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) {
        return apiError(c, 404, 'Workflow run not found');
      }
      const { cascadeFailures, cleanupWarnings, releasedWorktrees, blockedParentRunId, owner } =
        await abandonWorkflow(runId, await resolveRunActor(c));
      let message = [
        ...describeAbandonOwner(owner),
        `Abandoned workflow: ${run.workflow_name}`,
        ...describeReleasedWorktrees(releasedWorktrees),
      ].join(' ');
      for (const warning of cleanupWarnings ?? []) message += ` — warning: ${warning}`;
      if (cascadeFailures > 0) {
        message += ` — warning: ${String(cascadeFailures)} sub-run(s) could not be cancelled and may still be running`;
      }
      if (blockedParentRunId) {
        message += ` — parent run ${blockedParentRunId} was blocked on this sub-run and stays paused; resume it so it reads this sub-run's outcome, or abandon it too`;
      }
      return c.json({ success: true, message });
    } catch (error) {
      if (error instanceof RunActionForbiddenError) return apiError(c, 403, error.message);
      if (error instanceof AbandonOwnerNotStoppedError || error instanceof AbandonRefusedError) {
        return apiError(c, 409, error.message);
      }
      getLog().error({ err: error, runId }, 'api.workflow_run_abandon_failed');
      return apiError(c, 500, 'Failed to abandon workflow run');
    }
  });
}

export function registerRunCleanupRoutes(
  app: OpenAPIHono,
  operations: Pick<WorkflowOperations, 'resetWorkflowNodeSessions'>
): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);
  const { resetWorkflowNodeSessions } = operations;

  // DELETE /api/workflows/:name/node-sessions - Reset persisted per-node provider sessions
  registerOpenApiRoute(resetWorkflowNodeSessionsRoute, async c => {
    const workflowName = c.req.param('name') ?? '';
    if (!workflowName) {
      return apiError(c, 400, 'Workflow name is required');
    }
    const scope = c.req.query('scope') ?? undefined;
    const node = c.req.query('node') ?? undefined;
    const confirm = c.req.query('confirm') ?? undefined;
    // Cross-scope reset (no scope) is destructive — require explicit confirmation so a
    // dropped `scope` param can't silently wipe every conversation's sessions. Mirrors
    // the CLI `--yes` guard.
    if (scope === undefined && confirm !== 'all-scopes') {
      return apiError(
        c,
        400,
        'Refusing to reset sessions across all scopes without confirmation. Pass ?scope=<key> to narrow, or ?confirm=all-scopes to confirm.'
      );
    }
    try {
      // A scope key is a conversation's internal id. Under enforcement it is
      // authorized like any other conversation route, and the all-scopes reset, which reaches every user's
      // conversations at once, is not offered.
      if (installHasDistinctUsers()) {
        if (scope === undefined) {
          return apiError(
            c,
            403,
            'Resetting sessions across all scopes is not available while conversations are private. Pass ?scope=<conversation id> to reset one conversation.'
          );
        }
        const access = await authorizeConversation(c, { id: scope }, 'write');
        if ('error' in access) return access.error;
      }
      const { deleted } = await resetWorkflowNodeSessions({
        workflow_name: workflowName,
        scope_key: scope,
        node_id: node,
      });
      return c.json({ success: true, deleted });
    } catch (error) {
      getLog().error(
        { err: error, workflowName, scope, node },
        'api.workflow_reset_node_sessions_failed'
      );
      return apiError(c, 500, 'Failed to reset workflow node sessions');
    }
  });
}
