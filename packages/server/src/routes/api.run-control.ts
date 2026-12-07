import type { Context } from 'hono';
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import * as conversationDb from '@archon/core/db/conversations';
import * as workflowDb from '@archon/core/db/workflows';
import { requestEndTurn, type EndTurnRefusalReason } from '@archon/core/operations/end-turn';
import { RunActionForbiddenError } from '@archon/core/operations/run-authorization';
import {
  AbandonOwnerNotStoppedError,
  AbandonRefusedError,
  CancelRefusedError,
  type CancelWorkflowResult,
  resumeRefusalOf,
  type ResumeRefusal,
  describeAbandonOwner,
  describeReleasedWorktrees,
  type WorkflowOperations,
} from '@archon/core/operations/workflow-operations';
import { signalWorkflowWaitRequestSchema } from '@archon/core/schemas/workflow-run';
import { createSqlWorkflowHost } from '@archon/core/workflows/sql-host';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { TERMINAL_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import { endTurnRequestSchema } from '@archon/workflows/end-turn-request';
import { WorkflowRunDeleteRefusedError, checkedResumeCursor } from '@archon/workflows/store';
import { isConversationOwnershipEnforced } from '../auth';
import { resumeWorkflowRunFromServer } from '../services/workflow-resume-service';
import type { OrchestratorDispatch } from './api-message-dispatch';
import { authorizeConversation, resolveRunActor } from './api-request-auth';
import {
  apiError,
  getLog,
  getValidatedBody,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import {
  cancelWorkflowRunResponseSchema,
  resetWorkflowNodeSessionsParamsSchema,
  resetWorkflowNodeSessionsQuerySchema,
  resetWorkflowNodeSessionsResponseSchema,
  workflowRunActionResponseSchema,
  deleteWorkflowRunResponseSchema,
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

const cancelWorkflowRunRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/{runId}/cancel',
  tags: ['Workflows'],
  summary: 'Cancel a workflow run',
  request: { params: z.object({ runId: z.string() }) },
  responses: {
    200: {
      content: { 'application/json': { schema: cancelWorkflowRunResponseSchema } },
      description: 'Cancelled',
    },
    400: jsonError('Bad request'),
    403: jsonError('Run action forbidden'),
    404: jsonError('Not found'),
    409: jsonError(
      'No live owner answered, or the owner could not be stopped; the run was not changed'
    ),
    500: jsonError('Server error'),
  },
});

const resumeWorkflowRunRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/{runId}/resume',
  tags: ['Workflows'],
  summary: 'Resume a failed workflow run (dispatches resume on the parent web conversation)',
  request: { params: z.object({ runId: z.string() }) },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunActionResponseSchema } },
      description: 'Resumed',
    },
    400: jsonError('Bad request'),
    403: jsonError('Run action forbidden'),
    404: jsonError('Not found'),
    409: jsonError(
      'The run conflicts with other work and keeps its state: a busy resource, held item, full run limit or lost claim clears on retry; a removed checkout means restart the run from its record, and one still being removed clears only if that removal fails'
    ),
    500: jsonError('Server error'),
  },
});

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

const deleteWorkflowRunRoute = createRoute({
  method: 'delete',
  path: '/api/workflows/runs/{runId}',
  tags: ['Workflows'],
  summary: 'Delete a workflow run, its events and its files',
  request: { params: z.object({ runId: z.string() }) },
  responses: {
    200: {
      content: { 'application/json': { schema: deleteWorkflowRunResponseSchema } },
      description: 'Deleted; files lists any of its paths still on disk',
    },
    400: jsonError('Bad request'),
    403: jsonError('Run action forbidden'),
    404: jsonError('Not found'),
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
  {
    operations,
    dispatchToOrchestrator,
  }: {
    operations: Pick<
      WorkflowOperations,
      | 'assertRunActionAllowed'
      | 'cancelWorkflow'
      | 'resumeWorkflow'
      | 'signalWorkflowWait'
      | 'abandonWorkflow'
    >;
    dispatchToOrchestrator: OrchestratorDispatch;
  }
): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);
  const {
    assertRunActionAllowed,
    cancelWorkflow,
    resumeWorkflow,
    signalWorkflowWait,
    abandonWorkflow,
  } = operations;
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

  // POST /api/workflows/runs/:runId/cancel - Cancel a workflow run through the shared
  // owner-checked cancel: a pending run no process is starting is cancelled before it
  // starts, cooperative for a run this server executes, an owner stop for one another
  // process owns, and a 409 refusal when no owner answers or a process is starting it.
  registerOpenApiRoute(cancelWorkflowRunRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    try {
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) {
        return apiError(c, 404, 'Workflow run not found');
      }
      const result = await cancelWorkflow(runId, await resolveRunActor(c));
      return c.json({ success: true, message: cancelResultMessage(run.workflow_name, result) });
    } catch (error) {
      if (error instanceof RunActionForbiddenError) return apiError(c, 403, error.message);
      if (error instanceof CancelRefusedError) {
        return apiError(c, error.reason === 'not_running' ? 400 : 409, error.message);
      }
      getLog().error({ err: error, runId }, 'cancel_workflow_run_api_failed');
      return apiError(c, 500, 'Failed to cancel workflow run');
    }
  });

  // POST /api/workflows/runs/:runId/resume - Resume a workflow run
  registerOpenApiRoute(resumeWorkflowRunRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    try {
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) {
        return apiError(c, 404, 'Workflow run not found');
      }
      const actor = await resolveRunActor(c);
      await assertRunActionAllowed(run, actor, 'resume');
      const checked = await resumeWorkflow(runId, actor);
      // Dispatch resume by sending `/workflow resume <id>` to the parent web
      // conversation; the command handler validates the run and hands the
      // orchestrator a resume request carrying that run. Explicit targeting (not
      // a bare `/workflow run <name>`) so a genuinely-failed run resumes
      // directly instead of hitting the disambiguation prompt (#2075).
      if (!run.parent_conversation_id) {
        // No parent conversation to dispatch a chat message through at all —
        // every CLI-launched run (#2008). Execute directly instead of 400ing.
        return await resumeHeadlessRun(c, runId, checked, actor);
      }
      const parentConv = await conversationDb.getConversationById(run.parent_conversation_id);
      if (!parentConv?.platform_conversation_id || parentConv.platform_type !== 'web') {
        return apiError(
          c,
          400,
          `Cannot resume from web UI: the run's parent conversation is not a web conversation. Use \`archon workflow resume ${runId}\` from the CLI.`
        );
      }
      const resumeMessage = `/workflow resume ${run.id}`;
      // Resume executes as the user who clicked resume (sender-first, #1982),
      // not the conversation creator. Undefined on solo installs → fallback.
      await dispatchToOrchestrator(parentConv.platform_conversation_id, resumeMessage, {
        actor,
      });
      getLog().info(
        {
          runId,
          workflowName: run.workflow_name,
          platformConvId: parentConv.platform_conversation_id,
        },
        'api.workflow_run_resume_dispatched'
      );
      return c.json({
        success: true,
        message: `Resuming workflow: ${run.workflow_name}`,
      });
    } catch (error) {
      if (error instanceof RunActionForbiddenError) return apiError(c, 403, error.message);
      const refusal = resumeRefusalOf(error);
      if (refusal) return apiError(c, resumeRefusalStatus(refusal), refusal.message);
      getLog().error({ err: error, runId }, 'api.workflow_run_resume_failed');
      return apiError(c, 500, 'Failed to resume workflow run');
    }
  });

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
  operations: Pick<
    WorkflowOperations,
    'assertRunActionAllowed' | 'deleteWorkflowRun' | 'resetWorkflowNodeSessions'
  >
): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);
  const { assertRunActionAllowed, deleteWorkflowRun, resetWorkflowNodeSessions } = operations;

  // DELETE /api/workflows/runs/:runId - Delete a workflow run
  registerOpenApiRoute(deleteWorkflowRunRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    try {
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) {
        return apiError(c, 404, 'Workflow run not found');
      }
      const actor = await resolveRunActor(c);
      await assertRunActionAllowed(run, actor, 'delete');
      if (!TERMINAL_WORKFLOW_STATUSES.includes(run.status)) {
        return apiError(
          c,
          400,
          `Cannot delete workflow in '${run.status}' status — cancel it first`
        );
      }
      const files = await deleteWorkflowRun(runId, actor);
      const failed = files.failed.length;
      const message =
        failed === 0
          ? `Deleted workflow run: ${run.workflow_name}`
          : `Deleted workflow run: ${run.workflow_name}, but ${String(failed)} of its file path(s) could not be removed (see files.failed). Once the cause is fixed, archon workflow cleanup --orphans --yes removes them, once each is 6 hours past its last change.`;
      return c.json({
        success: true,
        message,
        files,
      });
    } catch (error) {
      if (error instanceof RunActionForbiddenError) return apiError(c, 403, error.message);
      if (error instanceof WorkflowRunDeleteRefusedError) return apiError(c, 400, error.message);
      getLog().error({ err: error, runId }, 'api.workflow_run_delete_failed');
      return apiError(c, 500, 'Failed to delete workflow run');
    }
  });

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
      if (isConversationOwnershipEnforced()) {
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

function cancelCleanupWarnings(warnings: readonly string[] = []): string {
  return warnings.map(warning => ` — warning: ${warning}`).join('');
}

async function resumeHeadlessRun(
  c: Context,
  runId: string,
  run: Parameters<typeof resumeWorkflowRunFromServer>[1],
  actor: Awaited<ReturnType<typeof resolveRunActor>>
): Promise<Response> {
  const headless = await resumeWorkflowRunFromServer(
    createSqlWorkflowHost(),
    run,
    actor.kind === 'user' ? actor.userId : undefined,
    undefined,
    checkedResumeCursor(run)
  );
  if (headless.kind === 'refused')
    return apiError(c, resumeRefusalStatus(headless.refusal), headless.refusal.message);
  if (headless.kind === 'unavailable') {
    return apiError(
      c,
      400,
      `The server cannot resume this run: ${headless.reason}. Resume it with \`archon workflow resume ${runId}\` from the CLI on the host that runs it.`
    );
  }
  getLog().info(
    { runId, workflowName: run.workflow_name },
    'api.workflow_run_resume_headless_dispatched'
  );
  return c.json({
    success: true,
    message: `Resuming workflow: ${run.workflow_name}`,
  });
}

/**
 * The status a resume refusal answers with. 409: the run conflicts with other work. For a
 * busy resource, a held item or checkout, a full run limit or a lost claim, the same request
 * can succeed once that work ends. A released checkout is final once the worktree is gone (the run is
 * restarted from its record; the message names the command) and can clear only if a removal
 * in progress fails. 400: the run itself cannot continue as asked.
 */
function resumeRefusalStatus(refusal: ResumeRefusal): 400 | 409 {
  switch (refusal.kind) {
    case 'not_resumable':
    case 'awaiting_answer':
    case 'live_owner':
    case 'owner_unreachable':
    case 'run_files_retired':
      return 400;
    case 'already_continuing':
    case 'resource_busy':
    case 'item_held':
    case 'checkout_held':
    case 'run_limit_full':
    case 'checkout_released':
      return 409;
    default: {
      const unhandled: never = refusal;
      throw new Error(`resumeRefusalStatus: unhandled refusal ${JSON.stringify(unhandled)}`);
    }
  }
}

/** The API's one-line report of a cancel that did not refuse. */
function cancelResultMessage(workflowName: string, result: CancelWorkflowResult): string {
  switch (result.kind) {
    case 'pending':
      return `Cancelled pending workflow: ${workflowName} (its workflow had not started)${cancelCleanupWarnings(result.cleanupWarnings)}`;
    case 'cooperative':
      return result.cancelled
        ? `Cancelled workflow: ${workflowName}${cancelCleanupWarnings(result.cleanupWarnings)}`
        : `Workflow ${workflowName} already finished — nothing to cancel.`;
    case 'stopped': {
      let message = `Stopped the run's live owner process (pid ${String(result.pid)}), then cancelled workflow: ${workflowName}`;
      message += cancelCleanupWarnings(result.cleanupWarnings);
      if (result.cascadeFailures > 0) {
        message += ` — warning: ${String(result.cascadeFailures)} sub-run(s) could not be cancelled and may still be running`;
      }
      if (result.blockedParentRunId) {
        message += ` — parent run ${result.blockedParentRunId} was blocked on this sub-run and stays paused; resume it so it reads this sub-run's outcome, or abandon it too`;
      }
      return message;
    }
  }
}
