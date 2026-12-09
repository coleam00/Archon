import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { rm, writeFile, unlink, mkdir } from 'fs/promises';
import { basename, join, dirname } from 'path';
import { loadConfig, loadRepoConfig } from '@archon/core';
import * as codebaseDb from '@archon/core/db/codebases';
import { readActorAiPrefs } from '@archon/core/operations/execution-user-ai-prefs';
import { requireUserAiPrefs } from '@archon/core/db/user-ai-prefs-store';
import {
  getWorkflowFolderSearchPaths,
  getHomeWorkflowsPath,
  isPathInside,
  getArchonHome,
} from '@archon/paths';
import { providerRegistry } from '@archon/providers';
import {
  discoverWorkflowsWithConfig,
  type ProposedFile,
} from '@archon/workflows/workflow-discovery';
import { readWorkflowOrigin } from '@archon/workflows/workflow-origin';
import {
  admitSave,
  isShipped,
  originOf,
  saveDestination,
  scopeFile,
  workflowByName,
  type SaveDestination,
} from '@archon/workflows/workflow-save';
import { nodeTypeName } from '@archon/workflows/node-type-name';
import { resolvedBodyNodes } from '@archon/workflows/graph-plan';
import { isLoopGroupNode } from '@archon/workflows/schemas/node-guards';
import type { DagNode } from '@archon/workflows/schemas/dag-node';
import type { WorkflowLoadResult, WorkflowWithSource } from '@archon/workflows/schemas/workflow';
import { parseWorkflow } from '@archon/workflows/loader';
import { isValidWorkflowName } from '@archon/workflows/command-validation';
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
import {
  authoredForm,
  serializeWorkflowPreservingText,
  WorkflowReadBackError,
} from './workflow-yaml';
import { workflowListResponseSchema } from './schemas/workflow-list.schemas';
import {
  workflowLoadErrorSchema,
  validateWorkflowBodySchema,
  validateWorkflowResponseSchema,
  getWorkflowResponseSchema,
  saveWorkflowBodySchema,
  deleteWorkflowResponseSchema,
} from './schemas/workflow.schemas';

const cwdQuerySchema = z.object({ cwd: z.string().optional() });
const workflowTargetQuerySchema = cwdQuerySchema.extend({
  source: z.enum(['project', 'global']).optional(),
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
    400: jsonError('Bad request'),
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
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const getWorkflowRoute = createRoute({
  method: 'get',
  path: '/api/workflows/{name}',
  tags: ['Workflows'],
  summary: 'Fetch a single workflow definition',
  request: {
    params: z.object({ name: z.string() }),
    query: cwdQuerySchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: getWorkflowResponseSchema } },
      description: 'Workflow definition',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const saveWorkflowRoute = createRoute({
  method: 'put',
  path: '/api/workflows/{name}',
  tags: ['Workflows'],
  summary: 'Save (create or update) a workflow',
  request: {
    params: z.object({ name: z.string() }),
    query: workflowTargetQuerySchema,
    body: { content: { 'application/json': { schema: saveWorkflowBodySchema } }, required: true },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: getWorkflowResponseSchema } },
      description: 'Saved workflow',
    },
    400: jsonError('Bad request'),
    409: jsonError('A new workflow would replace an existing file'),
    500: jsonError('Server error'),
  },
});

const deleteWorkflowRoute = createRoute({
  method: 'delete',
  path: '/api/workflows/{name}',
  tags: ['Workflows'],
  summary: 'Delete a user-defined workflow',
  request: {
    params: z.object({ name: z.string() }),
    query: workflowTargetQuerySchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: deleteWorkflowResponseSchema } },
      description: 'Deleted',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const INVALID_CWD = 'Invalid cwd: must match a registered codebase path';

/**
 * Validate that a caller-supplied `cwd` is rooted at a registered codebase path.
 * This prevents path traversal — callers cannot read/write outside known project roots.
 */
async function validateCwd(cwd: string): Promise<boolean> {
  const codebases = await codebaseDb.listCodebases();
  return codebases.some(cb =>
    isPathInside(cb.default_cwd, cwd, { includeRoot: true, lexical: true })
  );
}

/**
 * The project a request reads from: its validated `cwd`, else the first registered
 * codebase. `path` is undefined when neither exists.
 */
type WorkingDir = { valid: false } | { valid: true; path: string | undefined };

async function resolveWorkingDir(cwd: string | undefined): Promise<WorkingDir> {
  if (cwd) return (await validateCwd(cwd)) ? { valid: true, path: cwd } : { valid: false };
  const codebases = await codebaseDb.listCodebases();
  return { valid: true, path: codebases[0]?.default_cwd };
}

/**
 * The scope PUT and DELETE act on: the folder a new workflow is created in, and the
 * project discovery reads to find an existing one. A global target discovers with no
 * project, so a home workflow a project file shadows is still the one it acts on.
 */
interface WorkflowTarget {
  source: 'project' | 'global';
  dir: string;
  discoveryCwd: string | null;
}

async function resolveWorkflowTarget(
  query: z.infer<typeof workflowTargetQuerySchema>
): Promise<WorkflowTarget | { error: string }> {
  if (query.source === 'global') {
    return { source: 'global', dir: getHomeWorkflowsPath(), discoveryCwd: null };
  }
  const workingDir = await resolveWorkingDir(query.cwd);
  if (!workingDir.valid) return { error: INVALID_CWD };
  const projectRoot = workingDir.path || getArchonHome();
  return {
    source: 'project',
    dir: join(projectRoot, getWorkflowFolderSearchPaths()[0]),
    discoveryCwd: projectRoot,
  };
}

/**
 * The workflows of a project, or with no project (`null`) the bundled and home ones.
 * The list and every by-name route read this one result, so a name resolves to what
 * the list shows. A save passes the text it would write as `proposed`.
 */
function discover(cwd: string | null, proposed?: ProposedFile): Promise<WorkflowLoadResult> {
  return discoverWorkflowsWithConfig(cwd, loadConfig, providerRegistry, undefined, { proposed });
}

/**
 * The repo owner's curated recommended list (per-project only), filtered to discovered
 * names in declared order. Stale names are ignored (advisory).
 */
async function resolveRecommendedWorkflows(
  workingDir: string | undefined,
  discoveredNames: ReadonlySet<string>
): Promise<string[]> {
  if (!workingDir) return [];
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

async function listWorkflows(c: Context, workingDir: string | undefined): Promise<Response> {
  // No project context (no cwd query param and no registered codebases) —
  // pass null to discovery so it returns bundled + home-scoped workflows.
  // This avoids a misleading empty state on first run, before any project
  // is registered, when bundled defaults are present
  const result = await discover(workingDir ?? null);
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

async function getWorkflowDefinition(
  c: Context,
  name: string,
  workingDir: string | undefined
): Promise<Response> {
  const found = workflowByName(await discover(workingDir ?? null), name);
  if (found.kind === 'missing') return apiError(c, 404, `Workflow not found: ${name}`);
  if (found.kind === 'invalid') {
    return apiError(c, 500, `Workflow file is invalid: ${found.error.error}`);
  }
  const { entry } = found;
  const workflow = Object.assign({}, entry.workflow, entry.declared);
  // An installed workflow is read through its pack and edited there, not in the builder.
  if (entry.source === 'installed') {
    return c.json({ workflow, filename: entry.workflow.name, source: entry.source });
  }
  const origin = originOf(entry);
  const content = await readWorkflowOrigin(origin);
  const shipped = isShipped(entry);
  return c.json({
    workflow,
    authored: authoredForm(content),
    // A shipped workflow is reported under its bare file name, as bundled defaults always were.
    filename: shipped ? basename(origin.relativePath) : origin.relativePath,
    source: shipped ? 'bundled' : entry.source,
  });
}

/** The YAML to save, serialized over `existing` so the file keeps its comments and anchors. */
function serializeForSave(
  c: Context,
  name: string,
  definition: z.infer<typeof saveWorkflowBodySchema>['definition'],
  existing: string | undefined
): string | Response {
  try {
    return serializeWorkflowPreservingText(definition, existing);
  } catch (error) {
    if (error instanceof WorkflowReadBackError) {
      // A serializer defect, not bad input: writing would store a different workflow.
      getLog().error({ err: error, name }, 'workflow.save_readback_mismatch');
      return apiError(
        c,
        500,
        'Workflow was not saved: the serialized file would not match the submitted definition'
      );
    }
    const err = error instanceof Error ? error : new Error(String(error));
    getLog().error({ err, name }, 'workflow.serialize_failed');
    return apiError(c, 400, 'Failed to serialize workflow definition');
  }
}

/** Write `yaml` to `destination`; false when a create finds its file already there. */
async function writeSaved(
  destination: Exclude<SaveDestination, { kind: 'refused' }>,
  yaml: string
): Promise<boolean> {
  if (destination.kind === 'update') {
    if (yaml !== destination.existing) await writeFile(destination.path, yaml, 'utf-8');
    return true;
  }
  await mkdir(dirname(destination.path), { recursive: true });
  try {
    // A create never replaces a file: it may hold a workflow declaring another name.
    await writeFile(destination.path, yaml, { encoding: 'utf-8', flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/**
 * Discovery decides a save before anything is written: it plans where the save lands, then
 * reads the new text at that path, and the file is written only when that read is the
 * workflow of `name` in the target scope.
 */
async function saveWorkflowFile(
  c: Context,
  name: string,
  target: WorkflowTarget,
  definition: z.infer<typeof saveWorkflowBodySchema>['definition']
): Promise<Response> {
  const destination = await saveDestination(await discover(target.discoveryCwd), name, target);
  if (destination.kind === 'refused') {
    return apiError(c, destination.status, destination.reason, destination.detail);
  }
  const yaml = serializeForSave(
    c,
    name,
    definition,
    destination.kind === 'update' ? destination.existing : undefined
  );
  if (yaml instanceof Response) return yaml;

  const proposed = { path: destination.path, content: yaml };
  const admitted = admitSave(
    await discover(target.discoveryCwd, proposed),
    name,
    target,
    destination
  );
  if (admitted.kind === 'refused') {
    return apiError(c, 400, 'Workflow definition is invalid', admitted.detail);
  }
  if (!(await writeSaved(destination, yaml))) {
    return apiError(
      c,
      409,
      `Cannot create workflow '${name}': ${destination.relativePath} already exists`
    );
  }
  const { entry } = admitted;
  return c.json({
    workflow: Object.assign({}, entry.workflow, entry.declared),
    filename: destination.relativePath,
    source: target.source,
  });
}

async function deleteWorkflowFiles(
  c: Context,
  name: string,
  target: WorkflowTarget
): Promise<Response> {
  const found = workflowByName(await discover(target.discoveryCwd), name);
  if (found.kind === 'invalid') {
    return apiError(c, 500, 'Failed to delete workflow', found.error.error);
  }
  if (found.kind === 'missing') return apiError(c, 404, `Workflow not found: ${name}`);
  const { entry } = found;
  if (isShipped(entry)) {
    return apiError(c, 400, `Cannot delete bundled default workflow: ${name}`);
  }
  const file = scopeFile(entry, target.source);
  if (file === undefined) return apiError(c, 404, `Workflow not found: ${name}`);
  // A packaged workflow is its whole `<pack>/<workflow>/` folder.
  if (entry.workflow.pack !== undefined) await rm(dirname(file.path), { recursive: true });
  else await unlink(file.path);
  return c.json({ deleted: true, name });
}

export function registerWorkflowListRoute(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/workflows - Discover available workflows
  registerOpenApiRoute(getWorkflowsRoute, async c => {
    try {
      const workingDir = await resolveWorkingDir(c.req.query('cwd'));
      if (!workingDir.valid) return apiError(c, 400, INVALID_CWD);
      return await listWorkflows(c, workingDir.path);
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
  // MUST be registered before GET /api/workflows/:name so "validate" is not treated as :name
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

      // With a project, the same checks `archon validate workflows` runs on a loaded
      // workflow: its resources, then its parse warnings.
      const issues: ValidationIssue[] = [];
      if (cwd !== undefined) {
        const workingDir = await resolveWorkingDir(cwd);
        if (!workingDir.valid || workingDir.path === undefined) {
          return apiError(c, 400, INVALID_CWD);
        }
        const config = await loadConfig(workingDir.path);
        const userAiPrefs = await readActorAiPrefs(
          { getUserAiPrefs: requireUserAiPrefs },
          await resolveRunActor(c)
        );
        issues.push(
          ...(await validateWorkflowResources(
            result.workflow,
            workingDir.path,
            providerRegistry,
            { ...workflowValidationConfig(config), userAiPrefs },
            config.assistant
          ))
        );
      }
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

  // GET /api/workflows/:name - Fetch a single workflow definition
  registerOpenApiRoute(getWorkflowRoute, async c => {
    const name = c.req.param('name') ?? '';
    if (!isValidWorkflowName(name)) {
      return apiError(c, 400, 'Invalid workflow name');
    }

    try {
      const workingDir = await resolveWorkingDir(c.req.query('cwd'));
      if (!workingDir.valid) return apiError(c, 400, INVALID_CWD);
      return await getWorkflowDefinition(c, name, workingDir.path);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err, name }, 'workflow.get_failed');
      return apiError(c, 500, 'Failed to get workflow');
    }
  });

  // PUT /api/workflows/:name - Save (create or update) a workflow
  registerOpenApiRoute(saveWorkflowRoute, async c => {
    const name = c.req.param('name') ?? '';
    if (!isValidWorkflowName(name)) {
      return apiError(c, 400, 'Invalid workflow name');
    }

    const target = await resolveWorkflowTarget(getValidatedQuery(c, workflowTargetQuerySchema));
    if ('error' in target) return apiError(c, 400, target.error);

    const { definition } = getValidatedBody(c, saveWorkflowBodySchema);
    try {
      return await saveWorkflowFile(c, name, target, definition);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err, name }, 'workflow.save_failed');
      return apiError(c, 500, 'Failed to save workflow');
    }
  });

  // DELETE /api/workflows/:name - Delete a user-defined workflow
  registerOpenApiRoute(deleteWorkflowRoute, async c => {
    const name = c.req.param('name') ?? '';
    if (!isValidWorkflowName(name)) {
      return apiError(c, 400, 'Invalid workflow name');
    }

    const target = await resolveWorkflowTarget(getValidatedQuery(c, workflowTargetQuerySchema));
    if ('error' in target) return apiError(c, 400, target.error);

    try {
      return await deleteWorkflowFiles(c, name, target);
    } catch (err) {
      getLog().error({ err, name }, 'workflow.delete_failed');
      return apiError(c, 500, 'Failed to delete workflow');
    }
  });
}
