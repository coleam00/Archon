import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { statSync } from 'fs';
import { loadConfig, loadRepoConfig } from '@archon/core';
import * as codebaseDb from '@archon/core/db/codebases';
import { registeredProjectForPath } from '@archon/core/services/codebase-checkout-resolver';
import { readActorAiPrefs } from '@archon/core/operations/execution-user-ai-prefs';
import { requireUserAiPrefs } from '@archon/core/db/user-ai-prefs-store';
import { canonicalPath } from '@archon/paths/canonical-path';
import { providerRegistry } from '@archon/providers';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { nodeTypeName } from '@archon/workflows/node-type-name';
import { resolvedBodyNodes } from '@archon/workflows/graph-plan';
import { isLoopGroupNode } from '@archon/workflows/schemas/node-guards';
import type { DagNode } from '@archon/workflows/schemas/dag-node';
import type { WorkflowLoadResult, WorkflowWithSource } from '@archon/workflows/schemas/workflow';
import { parseWorkflow } from '@archon/workflows/loader';
import { validateWorkflowResources, type ValidationIssue } from '@archon/workflows/validator';
import { workflowValidationConfig } from '@archon/workflows/validation-config';
import { resolveRunActor } from './api-request-auth';
import {
  apiError,
  getLog,
  getValidatedBody,
  getValidatedQuery,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import { workflowListResponseSchema } from './schemas/workflow-list.schemas';
import {
  workflowLoadErrorSchema,
  validateWorkflowBodySchema,
  validateWorkflowResponseSchema,
} from './schemas/workflow.schemas';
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

const validateWorkflowRoute = createRoute({
  method: 'post',
  path: '/api/workflows/validate',
  tags: ['Workflows'],
  summary: 'Validate a workflow definition without saving',
  request: {
    query: cwdQuerySchema,
    body: {
      content: { 'application/json': { schema: validateWorkflowBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: validateWorkflowResponseSchema } },
      description: 'Validation result',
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
  // that is bad input, not a 500.
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return { refused: 'INVALID_CWD' };
  const project = await registeredProjectForPath(path, codebaseDb);
  return project ? { root: project.default_cwd } : { refused: 'INVALID_CWD' };
}

function refuseCwd(c: Context, code: CwdRefusal): Response {
  return c.json({ error: CWD_REFUSALS[code], code }, 400);
}

/** The workflows of a project: its own, the home ones and the bundled ones. */
function discover(cwd: string): Promise<WorkflowLoadResult> {
  return discoverWorkflowsWithConfig(cwd, loadConfig, providerRegistry);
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
 * A node as the list serves it: its closed kind under `kind`, the same value the pack graph
 * serves, in place of the engine's discriminator (`exec`, `agent`, ...). A loop group's body
 * nodes are served the same way.
 */
function listNode(node: DagNode): Record<string, unknown> {
  const kind = nodeTypeName(node);
  if (!isLoopGroupNode(node)) return { ...node, kind };
  const nodes = resolvedBodyNodes(node.loop_group).map(listNode);
  return { ...node, kind, loop_group: { ...node.loop_group, nodes } };
}

function workflowListEntry(ws: WorkflowWithSource): Record<string, unknown> {
  return {
    // Display shows what the AUTHOR wrote. Composition collapses workflow-level
    // node config onto the nodes and removes it (#1764), so the declared values are
    // layered back over the definition for this listing only — the console reads
    // `workflow.provider` to label a card, and execution never reads this response.
    workflow: {
      ...ws.workflow,
      ...ws.declared,
      nodes: ws.workflow.nodes.map(listNode),
    },
    source: ws.source,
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

export function registerWorkflowDefinitionRoutes(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // POST /api/workflows/validate - Validate a workflow definition without saving
  registerOpenApiRoute(validateWorkflowRoute, async c => {
    const { definition } = getValidatedBody(c, validateWorkflowBodySchema);
    const { cwd } = getValidatedQuery(c, cwdQuerySchema);

    let yamlContent: string;
    try {
      yamlContent = Bun.YAML.stringify(definition);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err }, 'workflow.serialize_failed');
      return apiError(c, 400, 'Failed to serialize workflow definition');
    }

    try {
      const project = await resolveProjectRoot(cwd);
      if ('refused' in project) return refuseCwd(c, project.refused);
      const { root } = project;
      const result = parseWorkflow(yamlContent, 'validate-input.yaml', providerRegistry);

      if (result.error) {
        const { error, errorType, problems } = result.error;
        return c.json({
          valid: false,
          errors: [error],
          issues: (problems ?? [{ message: error }]).map(problem => ({
            level: 'error' as const,
            field: errorType,
            ...problem,
          })),
        });
      }

      // The same checks `archon validate workflows` runs on a loaded workflow: its
      // resources in the project, then its parse warnings.
      const config = await loadConfig(root);
      const userAiPrefs = await readActorAiPrefs(
        { getUserAiPrefs: requireUserAiPrefs },
        await resolveRunActor(c)
      );
      const issues: ValidationIssue[] = await validateWorkflowResources(
        result.workflow,
        root,
        providerRegistry,
        { ...workflowValidationConfig(config), userAiPrefs },
        config.assistant
      );
      for (const warning of result.warnings) {
        issues.push({ level: 'warning', field: 'parse_warning', message: warning });
      }
      return c.json({
        valid: !issues.some(issue => issue.level === 'error'),
        issues: issues.map(({ level, nodeId, field, message, hint }) => ({
          level,
          nodeId,
          field,
          message,
          hint,
        })),
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err }, 'workflow.validate_failed');
      return apiError(c, 500, 'Failed to validate workflow');
    }
  });
}
