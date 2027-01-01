/**
 * GET /api/workflows/runs/{runId}/graph: the nodes of the workflow a run ran, resolved as a
 * resume resolves it (`workflowOfRun`). Verifying the recorded source and discovering the
 * workflow in it costs too much for the run detail, which is read again on every live event;
 * the node states come from there.
 */
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { stageNodes } from '@archon/workflows/pack-graph-nodes';
import type { WorkflowStoreReader } from '@archon/workflows/store-reader';
import type { RouteStores } from '../services/route-stores';
import { apiError, getLog, jsonError, openApiRouteRegistrar } from './api-route-kit';
import { workflowRunGraphResponseSchema } from './schemas/workflow.schemas';

const getRunGraphRoute = createRoute({
  method: 'get',
  path: '/api/workflows/runs/{runId}/graph',
  tags: ['Workflows'],
  summary: 'Get the nodes and dependencies of the workflow a run ran',
  description:
    'Read from the workflow source the run recorded, so a later change to the workflow does not change the answer. A run from before Archon recorded sources is answered from the current definition, as a resume continues it. The nodes of a loop group follow it, with its id as their loopGroup, and the loop group carries its round limit as maxIterations. The states of the nodes are in the run detail.',
  request: { params: z.object({ runId: z.string() }) },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunGraphResponseSchema } },
      description: 'OK',
    },
    404: jsonError('Workflow run not found'),
    409: jsonError(
      'The workflow the run ran cannot be read: its recorded source is gone or changed, or the run is in no registered project'
    ),
    500: jsonError('Server error'),
  },
});

export function registerRunGraphRoute(
  app: OpenAPIHono,
  deps: Pick<RouteStores, 'workflowOfRun'> & { getRun: WorkflowStoreReader['getWorkflowRun'] }
): void {
  openApiRouteRegistrar(app)(getRunGraphRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    try {
      const run = await deps.getRun(runId);
      if (!run) return apiError(c, 404, 'Workflow run not found');
      const resolved = await deps.workflowOfRun(run);
      if ('refused' in resolved) return apiError(c, 409, resolved.refused);
      return c.json({ nodes: stageNodes(resolved.workflow) });
    } catch (error) {
      getLog().error({ err: error, runId }, 'get_run_graph_failed');
      return apiError(c, 500, "Failed to read the run's graph");
    }
  });
}
