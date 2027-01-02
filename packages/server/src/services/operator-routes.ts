/**
 * What the server's API routes hold of the operator table: its HTTP routes, the Web chat
 * dispatch, and the attention list's reads. No store is in reach through it, so a route
 * cannot write around the table with the operator deps (`operator-deps.ts`), which only the
 * table's own paths open: `registerOperatorOperationRoutes` and the orchestrator dispatch.
 * Route modules may not import `operator-deps.ts` (`scripts/check-operator-surface.ts`).
 */
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { CloneOptions, ConversationLockManager } from '@archon/core';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import type { WebAdapter } from '../adapters/web';
import { appVersion } from '../app-version';
import {
  createOrchestratorDispatch,
  type OrchestratorDispatch,
} from '../routes/api-message-dispatch';
import { registerOperatorOperationRoutes } from '../routes/api.operator-operations';
import { registerMcpRoute } from '../mcp/mcp-route';
import type { RunAttentionRouteDeps } from '../routes/api.run-attention';
import { serverOperatorDeps } from './operator-deps';

export interface OperatorRoutes {
  /** Registers an HTTP route for every operator operation, and the MCP server at `/mcp`. */
  register(app: OpenAPIHono): void;
  /** Web chat's dispatch into the orchestrator, whose chat tools run the operations. */
  dispatch(webAdapter: WebAdapter, lockManager: ConversationLockManager): OrchestratorDispatch;
  /** The attention queue and answer permission the attention list reads. */
  attention: RunAttentionRouteDeps;
}

export function operatorRoutes(deps: OperatorDeps): OperatorRoutes {
  return {
    register: app => {
      registerOperatorOperationRoutes(app, deps);
      registerMcpRoute(app, deps);
    },
    dispatch: (webAdapter, lockManager) =>
      createOrchestratorDispatch(webAdapter, lockManager, deps),
    attention: { queue: deps.queue, operations: deps.operations },
  };
}

/**
 * The routes over deps for a server that hosts only Web chat, drains no queued starts and
 * wakes no run: what the API-types generator and route tests register. A registration clones
 * with `registration`'s GitHub App, as the routes' own inspect does.
 */
export function webOnlyOperatorRoutes(
  webAdapter: WebAdapter,
  registration: Pick<CloneOptions, 'githubAppAuth'> = {}
): OperatorRoutes {
  return operatorRoutes(
    serverOperatorDeps({
      platforms: new Map([['web', webAdapter]]),
      webAdapter,
      drainQueuedStarts: async () => ({
        hostIds: [],
        refusedStarts: [],
        retryingStarts: [],
        failures: [],
      }),
      // Nothing here drains, so a start recorded through these routes waits for its host.
      triggerHostId: 'web-only',
      drainedHostIds: [],
      wakes: false,
      appVersion,
      githubAppAuth: registration.githubAppAuth,
    })
  );
}
