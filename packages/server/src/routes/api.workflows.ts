import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { statSync } from 'fs';
import { loadConfig, loadRepoConfig } from '@archon/core';
import * as codebaseDb from '@archon/core/db/codebases';
import { registeredProjectForPath } from '@archon/core/services/codebase-checkout-resolver';
import { canonicalPath } from '@archon/paths/canonical-path';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { nodeTypeName } from '@archon/workflows/node-type-name';
import { isIncludeOnly } from '@archon/workflows/workflow-inputs';
import { isLoopNode } from '@archon/workflows/schemas/node-guards';
import type { DagNode } from '@archon/workflows/schemas/dag-node';
import type { WorkflowLoadResult, WorkflowWithSource } from '@archon/workflows/schemas/workflow';
import {
  apiError,
  getLog,
  getValidatedQuery,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import { workflowListResponseSchema } from './schemas/workflow-list.schemas';
import { workflowLoadErrorSchema } from './schemas/workflow.schemas';
import { errorSchema } from './schemas/common.schemas';

/** Why a workflow route refused its `cwd`: missing, or in no registered project. */
const cwdRefusalSchema = z.enum(['CWD_REQUIRED', 'INVALID_CWD']);
type CwdRefusal = z.infer<typeof cwdRefusalSchema>;
const CWD_REFUSALS: Record<CwdRefusal, string> = {
  CWD_REQUIRED: 'cwd is required',
  INVALID_CWD: 'Invalid cwd: not inside a registered project',
};

/** A workflow route's 400: a refused `cwd` carries its `code`, other bad input has none. */
const workflowBadRequestSchema = errorSchema
  .extend({
    code: cwdRefusalSchema
      .optional()
      .openapi({ description: 'Why the cwd was refused: missing, or in no registered project' }),
  })
  .openapi('WorkflowBadRequest');
const workflowBadRequest = {
  content: { 'application/json': { schema: workflowBadRequestSchema } },
  description: 'Bad request',
};

const cwdQuerySchema = z.object({
  // Optional to the validator so the handler answers a missing cwd with its own code
  // (`resolveProjectRoot`); published as required, which is what the handler enforces.
  cwd: z
    .string()
    .optional()
    .openapi({
      param: { required: true },
      description:
        "A path inside a registered project. The route acts on that project's root. Missing is 400 CWD_REQUIRED; in no registered project, 400 INVALID_CWD.",
    }),
});
const getWorkflowsRoute = createRoute({
  method: 'get',
  path: '/api/workflows',
  tags: ['Workflows'],
  summary: 'List available workflows',
  request: { query: cwdQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowListResponseSchema } },
      description: 'OK',
    },
    400: workflowBadRequest,
    500: jsonError('Server error'),
  },
});

/**
 * The root (`default_cwd`) of the registered project `cwd` is in, or why it is refused.
 * Membership is the resolver's, as everywhere else in Archon: `~`, symlinks and linked
 * worktrees resolve as core resolves them.
 */
async function resolveProjectRoot(
  cwd: string | undefined
): Promise<{ root: string } | { refused: CwdRefusal }> {
  if (!cwd) return { refused: 'CWD_REQUIRED' };
  const path = await canonicalPath(cwd);
  // The resolver runs git in `cwd` and throws for a missing path or a file; for a request
  // that is bad input, not a 500. A path beneath a regular file stats as ENOTDIR, which
  // throwIfNoEntry does not suppress, so it folds into the same refusal; other stat
  // failures (EACCES, ELOOP) still surface.
  try {
    if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      return { refused: 'INVALID_CWD' };
    }
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ENOTDIR') throw error;
    return { refused: 'INVALID_CWD' };
  }
  const project = await registeredProjectForPath(path, codebaseDb);
  return project ? { root: project.default_cwd } : { refused: 'INVALID_CWD' };
}

function refuseCwd(c: Context, code: CwdRefusal): Response {
  return c.json({ error: CWD_REFUSALS[code], code }, 400);
}

/** The workflows of a project: its own, the home ones and the bundled ones. */
function discover(cwd: string): Promise<WorkflowLoadResult> {
  return discoverWorkflowsWithConfig(cwd, loadConfig);
}

/**
 * The repo owner's curated recommended list (per-project only), filtered to discovered
 * names in declared order. Stale names are ignored (advisory).
 */
async function resolveRecommendedWorkflows(
  workingDir: string,
  discoveredNames: ReadonlySet<string>
): Promise<string[]> {
  const repoConfig = await loadRepoConfig(workingDir);
  const recommended = new Set<string>();
  for (const name of repoConfig.recommendedWorkflows ?? []) {
    if (discoveredNames.has(name)) recommended.add(name);
    else getLog().debug({ workingDir, name }, 'workflows.recommended_workflow_not_found');
  }
  return [...recommended];
}

/**
 * A node as the list serves it, body nodes of a loop included: `kindOf` names it, and a loop's
 * settings go out under the API's key for them, `loop_group`.
 */
function servedNode(node: DagNode, kindOf: (node: DagNode) => string): Record<string, unknown> {
  const kind = kindOf(node);
  if (!isLoopNode(node)) return { ...node, kind };
  const { loop, ...rest } = node;
  const nodes = loop.nodes.map(child => servedNode(child, kindOf));
  return { ...rest, kind, loop_group: { ...loop, nodes } };
}

/** With its closed kind, the value the pack graph serves, not the engine's (`exec`, `agent`, ...). */
const listNode = (node: DagNode): Record<string, unknown> => servedNode(node, nodeTypeName);

/** As the resolved workflow's `plan` holds it, with the engine's own kind. */
const planNode = (node: DagNode): Record<string, unknown> => servedNode(node, ({ kind }) => kind);

function workflowListEntry(ws: WorkflowWithSource): Record<string, unknown> {
  const { plan } = ws.workflow;
  return {
    // Display shows what the AUTHOR wrote. Composition collapses workflow-level
    // node config onto the nodes and removes it (#1764), so the declared values are
    // layered back over the definition for this listing only — the console reads
    // `workflow.provider` to label a card, and execution never reads this response.
    workflow: {
      ...ws.workflow,
      ...ws.declared,
      nodes: ws.workflow.nodes.map(listNode),
      plan: {
        ...plan,
        nodes: plan.nodes.map(planNode),
        layers: plan.layers.map(layer => layer.map(planNode)),
      },
    },
    source: ws.source,
    includeOnly: isIncludeOnly(ws.workflow.inputs),
    // Keys the engine dropped from this YAML (#2213) — the console is the
    // surface most authors edit workflows on, so it has to carry them.
    ...(ws.parseWarnings && ws.parseWarnings.length > 0
      ? { parseWarnings: [...ws.parseWarnings] }
      : {}),
  };
}

async function listWorkflows(c: Context, workingDir: string): Promise<Response> {
  const result = await discover(workingDir);
  const discoveredNames = new Set(result.workflows.map(ws => ws.workflow.name));
  return c.json({
    workflows: result.workflows.map(workflowListEntry),
    recommended: await resolveRecommendedWorkflows(workingDir, discoveredNames),
    errors:
      result.errors.length > 0
        ? result.errors.map(error => workflowLoadErrorSchema.parse(error))
        : undefined,
  });
}

export function registerWorkflowListRoute(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/workflows - Discover available workflows
  registerOpenApiRoute(getWorkflowsRoute, async c => {
    try {
      const project = await resolveProjectRoot(getValidatedQuery(c, cwdQuerySchema).cwd);
      if ('refused' in project) return refuseCwd(c, project.refused);
      return await listWorkflows(c, project.root);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err }, 'workflow_discovery_failed');
      return apiError(c, 500, `Workflow discovery failed: ${err.message}`);
    }
  });
}
