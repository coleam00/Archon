import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { statSync } from 'fs';
import { lstat, mkdir, realpath, rm, unlink, writeFile } from 'fs/promises';
import { basename, dirname, join } from 'path';
import { loadConfig, loadRepoConfig } from '@archon/core';
import * as codebaseDb from '@archon/core/db/codebases';
import { registeredProjectForPath } from '@archon/core/services/codebase-checkout-resolver';
import { readActorAiPrefs } from '@archon/core/operations/execution-user-ai-prefs';
import { requireUserAiPrefs } from '@archon/core/db/user-ai-prefs-store';
import { getWorkflowFolderSearchPaths, getHomeWorkflowsPath, isPathInside } from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { providerRegistry } from '@archon/providers';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { readWorkflowOrigin } from '@archon/workflows/workflow-origin';
import { AmbiguousSourcePackError, sourcePackFolder } from '@archon/workflows/workflow-source';
import {
  isShipped,
  originOf,
  proposedFiles,
  saveDestination,
  saveVerdict,
  scopeFile,
  workflowByName,
  type SaveDestination,
  type WorkflowFiles,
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
    400: workflowBadRequest,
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
    400: workflowBadRequest,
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
    400: workflowBadRequest,
    404: jsonError('Not found'),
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

/**
 * The scope PUT and DELETE act on: the folder a new workflow is created in, and the
 * project discovery reads to find an existing one. A global target discovers with no
 * project, so a home workflow a project file shadows is still the one it acts on.
 */
interface WorkflowTarget {
  source: 'project' | 'global';
  dir: string;
  discoveryCwd: string | null;
  /** The project root of a project target; absent for the home workflows folder. */
  projectRoot?: string;
  /** The project the request names (`cwd`), whose GET and list must show a saved workflow. */
  requestRoot: string;
}

async function resolveWorkflowTarget(
  query: z.infer<typeof workflowTargetQuerySchema>
): Promise<WorkflowTarget | { refused: CwdRefusal }> {
  const project = await resolveProjectRoot(query.cwd);
  if ('refused' in project) return project;
  if (query.source === 'global') {
    return {
      source: 'global',
      dir: getHomeWorkflowsPath(),
      discoveryCwd: null,
      requestRoot: project.root,
    };
  }
  return {
    source: 'project',
    dir: join(project.root, getWorkflowFolderSearchPaths()[0]),
    discoveryCwd: project.root,
    projectRoot: project.root,
    requestRoot: project.root,
  };
}

/**
 * The folder a project's workflow files live in, the one a save or delete may act in:
 * the project's workflow folder, or the whole root when the root is itself a pack folder
 * (`sourcePackFolder`, as discovery reads it). An ambiguous pack folder is a load error
 * discovery already reports; the bound then falls back to the workflow folder.
 */
async function projectWorkflowsBound(projectRoot: string): Promise<string> {
  let pack: Awaited<ReturnType<typeof sourcePackFolder>> = null;
  try {
    pack = await sourcePackFolder(projectRoot);
  } catch (error) {
    if (!(error instanceof AmbiguousSourcePackError)) throw error;
  }
  return pack?.dir ?? join(projectRoot, getWorkflowFolderSearchPaths()[0]);
}

/**
 * Whether acting on `path` stays in the project's workflow files once links resolve
 * (`projectWorkflowsBound`), so no symlinked folder or file leads a project save or delete
 * into other project files or out of the project. A home target is always in its own folder.
 */
async function staysInProjectWorkflows(target: WorkflowTarget, path: string): Promise<boolean> {
  if (target.projectRoot === undefined) return true;
  const destination = await destinationOf(path);
  if (destination === null) return false;
  const bound = await projectWorkflowsBound(target.projectRoot);
  return isPathInside(bound, destination, { includeRoot: true });
}

/**
 * Where a write to `path` lands: an entry that exists resolves through its links, and a
 * missing one joins its resolved parent. Null when an entry exists but its link leads
 * nowhere: a write would create the link's target, which is not known before it happens.
 * `canonicalPath` keeps such a link's own spelling, which is right for naming a removed
 * checkout but not for bounding a write.
 */
async function destinationOf(path: string): Promise<string | null> {
  try {
    await lstat(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    const parent = await destinationOf(dirname(path));
    return parent === null ? null : join(parent, basename(path));
  }
  try {
    return await realpath(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    return null;
  }
}
const OUTSIDE_PROJECT_WORKFLOWS = "Workflow path leads outside the project's workflow folder";

/**
 * The workflows of a project, or with no project (`null`) the bundled and home ones.
 * The list and every by-name route read this one result, so a name resolves to what
 * the list shows.
 */
function discover(cwd: string | null, files?: WorkflowFiles): Promise<WorkflowLoadResult> {
  return discoverWorkflowsWithConfig(cwd, loadConfig, providerRegistry, undefined, { files });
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

async function getWorkflowDefinition(
  c: Context,
  name: string,
  workingDir: string
): Promise<Response> {
  const found = workflowByName(await discover(workingDir), name);
  if (found.kind === 'missing') return apiError(c, 404, `Workflow not found: ${name}`);
  if (found.kind === 'invalid') {
    return apiError(c, 500, `Workflow file is invalid: ${found.error.error}`);
  }
  const { entry } = found;
  // An installed workflow is read through its pack and edited there, not through this API.
  if (entry.source === 'installed') {
    const workflow = Object.assign({}, entry.workflow, entry.declared);
    return c.json({ workflow, filename: entry.workflow.name, source: entry.source });
  }
  const origin = originOf(entry);
  const content = await readWorkflowOrigin(origin);
  if (entry.definition === undefined) {
    throw new Error(`Discovered workflow '${entry.workflow.name}' has no definition`);
  }
  const shipped = isShipped(entry);
  return c.json({
    // The file's own definition, as discovery parsed it: includes as written, no plan.
    workflow: entry.definition,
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
 * Discovery picks the file a save acts on (`saveDestination`) and judges the save: it must
 * load the workflow under `name` from that file and keep every other workflow loading
 * (`saveVerdict`). A refused save writes nothing, and a create never replaces a file.
 */
async function saveWorkflowFile(
  c: Context,
  name: string,
  target: WorkflowTarget,
  definition: z.infer<typeof saveWorkflowBodySchema>['definition']
): Promise<Response> {
  const before = await discover(target.discoveryCwd);
  const destination = await saveDestination(before, name, target);
  if (destination.kind === 'refused') {
    return apiError(c, destination.status, destination.reason, destination.detail);
  }
  // The file itself: a write follows a symlinked workflow file.
  if (!(await staysInProjectWorkflows(target, destination.path)))
    return apiError(c, 400, OUTSIDE_PROJECT_WORKFLOWS);
  const yaml = serializeForSave(
    c,
    name,
    definition,
    destination.kind === 'update' ? destination.existing : undefined
  );
  if (yaml instanceof Response) return yaml;

  // Discovery itself judges the save, over the disk with the new file in it, before
  // anything is written. A home save is judged again as the requesting project reads it.
  const files = proposedFiles(destination.path, yaml);
  const judged = { before, after: await discover(target.discoveryCwd, files) };
  const project =
    target.discoveryCwd === target.requestRoot
      ? undefined
      : {
          before: await discover(target.requestRoot),
          after: await discover(target.requestRoot, files),
        };
  const verdict = saveVerdict(judged, name, target, destination, project);
  if (verdict.kind === 'refused') return apiError(c, 400, verdict.reason, verdict.detail);
  if (!(await writeSaved(destination, yaml))) {
    return apiError(
      c,
      409,
      `Cannot create workflow '${name}': ${destination.relativePath} already exists`
    );
  }
  if (verdict.entry.definition === undefined) {
    throw new Error(`Discovered workflow '${name}' has no definition`);
  }
  return c.json({
    // The file's own definition, as discovery parsed it and GET serves it.
    workflow: verdict.entry.definition,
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
  // A packaged workflow is its whole `<pack>/[<group>/]<workflow>/` folder.
  const removed = entry.workflow.pack !== undefined ? dirname(file.path) : file.path;
  // The folder holding what is removed: removing a link itself never reaches its target.
  if (!(await staysInProjectWorkflows(target, dirname(removed))))
    return apiError(c, 400, OUTSIDE_PROJECT_WORKFLOWS);
  if (entry.workflow.pack !== undefined) await rm(removed, { recursive: true });
  else await unlink(removed);
  return c.json({ deleted: true, name });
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

  // GET /api/workflows/:name - Fetch a single workflow definition
  registerOpenApiRoute(getWorkflowRoute, async c => {
    const name = c.req.param('name') ?? '';
    if (!isValidWorkflowName(name)) {
      return apiError(c, 400, 'Invalid workflow name');
    }

    try {
      const project = await resolveProjectRoot(getValidatedQuery(c, cwdQuerySchema).cwd);
      if ('refused' in project) return refuseCwd(c, project.refused);
      return await getWorkflowDefinition(c, name, project.root);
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

    const { definition } = getValidatedBody(c, saveWorkflowBodySchema);
    try {
      const target = await resolveWorkflowTarget(getValidatedQuery(c, workflowTargetQuerySchema));
      if ('refused' in target) return refuseCwd(c, target.refused);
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

    try {
      const target = await resolveWorkflowTarget(getValidatedQuery(c, workflowTargetQuerySchema));
      if ('refused' in target) return refuseCwd(c, target.refused);
      return await deleteWorkflowFiles(c, name, target);
    } catch (err) {
      getLog().error({ err, name }, 'workflow.delete_failed');
      return apiError(c, 500, 'Failed to delete workflow');
    }
  });
}
