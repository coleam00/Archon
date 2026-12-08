import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { existsSync } from 'fs';
import { lstat, mkdir, realpath, rm, unlink, writeFile } from 'fs/promises';
import { basename, dirname, join } from 'path';
import { loadConfig, loadRepoConfig } from '@archon/core';
import * as codebaseDb from '@archon/core/db/codebases';
import { registeredProjectForPath } from '@archon/core/services/codebase-checkout-resolver';
import { readActorAiPrefs } from '@archon/core/operations/execution-user-ai-prefs';
import { requireUserAiPrefs } from '@archon/core/db/user-ai-prefs-store';
import { findCommandFiles } from '@archon/core/utils/commands';
import {
  getWorkflowFolderSearchPaths,
  getCommandFolderSearchPaths,
  getBundledWorkflowsPath,
  getHomeCommandsPath,
  getHomeWorkflowsPath,
  isPathInside,
} from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { providerRegistry } from '@archon/providers';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { parseWorkflow } from '@archon/workflows/loader';
import { resolveWorkflowName } from '@archon/workflows/router';
import { isValidWorkflowName } from '@archon/workflows/command-validation';
import { validateWorkflowResources, type ValidationIssue } from '@archon/workflows/validator';
import { workflowValidationConfig } from '@archon/workflows/validation-config';
import { BUNDLED_COMMANDS, isBinaryBuild } from '@archon/workflows/defaults';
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
  findBundledWorkflow,
  findFlatWorkflowAt,
  findPackagedWorkflowAt,
  findProjectWorkflowAt,
  findWorkflowAt,
  isBundledWorkflowsRoot,
  PackagedWorkflowFolderError,
  projectWorkflowsBound,
} from './workflow-files';
import type { RawWorkflowFile, WorkflowFile } from './workflow-files';
import { serializeWorkflowPreservingText, WorkflowReadBackError } from './workflow-yaml';
import {
  workflowListResponseSchema,
  workflowLoadErrorSchema,
  validateWorkflowBodySchema,
  validateWorkflowResponseSchema,
  getWorkflowResponseSchema,
  saveWorkflowBodySchema,
  deleteWorkflowResponseSchema,
  commandListResponseSchema,
  workflowSourceSchema,
} from './schemas/workflow.schemas';
import { errorSchema } from './schemas/common.schemas';

type WorkflowSource = z.infer<typeof workflowSourceSchema>;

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
const commandsQuerySchema = z.object({
  cwd: z.string().optional().openapi({
    description:
      "A path inside a registered project, whose root's commands are listed. Without it, the first registered project's.",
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

const getCommandsRoute = createRoute({
  method: 'get',
  path: '/api/commands',
  tags: ['Commands'],
  summary: 'List available command names for the workflow node palette',
  request: { query: commandsQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: commandListResponseSchema } },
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
  // The resolver throws for a missing path; for a request that is bad input, not a 500.
  if (!existsSync(path)) return { refused: 'INVALID_CWD' };
  const project = await registeredProjectForPath(path, codebaseDb);
  return project ? { root: project.default_cwd } : { refused: 'INVALID_CWD' };
}

function refuseCwd(c: Context, code: CwdRefusal): Response {
  return c.json({ error: CWD_REFUSALS[code], code }, 400);
}

/**
 * The workflows folder PUT and DELETE write to. A project target keeps its root, so an
 * existing workflow of a pack folder project is found where discovery lists it.
 */
interface WorkflowTarget {
  source: 'project' | 'global';
  dir: string;
  /** The project root of a project target; absent for the home workflows folder. */
  projectRoot?: string;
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

/** The existing workflow file a PUT or DELETE of `name` acts on. */
function findTargetWorkflow(target: WorkflowTarget, name: string): Promise<RawWorkflowFile | null> {
  return target.projectRoot !== undefined && !isBundledWorkflowsRoot(target.dir)
    ? findProjectWorkflowAt(target.projectRoot, name)
    : findWorkflowAt(target.dir, name);
}

async function resolveWorkflowTarget(
  query: z.infer<typeof workflowTargetQuerySchema>
): Promise<WorkflowTarget | { refused: CwdRefusal }> {
  const project = await resolveProjectRoot(query.cwd);
  if ('refused' in project) return project;
  if (query.source === 'global') return { source: 'global', dir: getHomeWorkflowsPath() };
  return {
    source: 'project',
    dir: join(project.root, getWorkflowFolderSearchPaths()[0]),
    projectRoot: project.root,
  };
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

type DiscoveredWorkflow = Awaited<
  ReturnType<typeof discoverWorkflowsWithConfig>
>['workflows'][number];

function workflowListEntry(ws: DiscoveredWorkflow): Record<string, unknown> {
  return {
    // Display shows what the AUTHOR wrote. Composition collapses workflow-level
    // node config onto the nodes and removes it (#1764), so the declared values are
    // layered back over the definition for this listing only — the console reads
    // `workflow.provider` to label a card, and execution never reads this response.
    workflow: Object.assign({}, ws.workflow, ws.declared),
    source: ws.source,
    // Keys the engine dropped from this YAML (#2213) — the console is the
    // surface most authors edit workflows on, so it has to carry them.
    ...(ws.parseWarnings && ws.parseWarnings.length > 0
      ? { parseWarnings: [...ws.parseWarnings] }
      : {}),
  };
}

async function listWorkflows(c: Context, workingDir: string): Promise<Response> {
  const result = await discoverWorkflowsWithConfig(workingDir, loadConfig, providerRegistry);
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

/**
 * An installed workflow (`owner/plugin:entrypoint`) has no file under a project or
 * home tree to find by name; it resolves through the catalog, by the same rule the
 * CLI and chat use for a qualified name. Any other name, including a legacy file
 * whose name contains `:`, is left to the file lookups.
 */
async function findInstalledWorkflow(
  name: string,
  workingDir: string
): Promise<Record<string, unknown> | undefined> {
  if (!name.includes(':')) return undefined;
  const { workflows } = await discoverWorkflowsWithConfig(workingDir, loadConfig, providerRegistry);
  const hit = resolveWorkflowName(
    name,
    workflows.filter(entry => entry.source === 'installed').map(entry => entry.workflow)
  );
  const entry = hit && workflows.find(candidate => candidate.workflow === hit);
  if (!entry) return undefined;
  return {
    workflow: Object.assign({}, entry.workflow, entry.declared),
    filename: entry.workflow.name,
    source: entry.source,
  };
}

/** One place GET /api/workflows/:name looks for a workflow file. */
interface WorkflowLookup {
  source: WorkflowSource;
  /** Prefix of the 500 returned when the file found here does not parse. */
  invalidLabel: string;
  /** Log event and message for a failed read; absent lets the error reach the route's catch. */
  readFailure?: { event: string; message: string };
  find(): Promise<WorkflowFile | null>;
}

/** The workflow lookups in discovery order: project, home, bundled, then source defaults. */
function workflowLookups(name: string, workingDir: string): WorkflowLookup[] {
  const projectWorkflowsRoot = join(workingDir, getWorkflowFolderSearchPaths()[0]);
  const lookups: WorkflowLookup[] = [
    {
      source: 'project',
      invalidLabel: 'Workflow file is invalid',
      readFailure: { event: 'workflow.fetch_failed', message: 'Failed to read workflow' },
      // A source checkout's own bundled packs are found, and fail, as bundled, below.
      find: () =>
        isBundledWorkflowsRoot(projectWorkflowsRoot)
          ? findFlatWorkflowAt(projectWorkflowsRoot, name)
          : findProjectWorkflowAt(workingDir, name),
    },
    {
      source: 'global',
      invalidLabel: 'Home workflow file is invalid',
      readFailure: {
        event: 'workflow.fetch_home_failed',
        message: 'Failed to read home-scoped workflow',
      },
      find: () => findWorkflowAt(getHomeWorkflowsPath(), name),
    },
    {
      source: 'bundled',
      invalidLabel: 'Bundled workflow is invalid',
      find: async () => findBundledWorkflow(name),
    },
  ];
  if (!isBinaryBuild()) {
    lookups.push({
      source: 'bundled',
      invalidLabel: 'Default workflow is invalid',
      readFailure: {
        event: 'workflow.fetch_default_failed',
        message: 'Failed to read default workflow',
      },
      find: () => findPackagedWorkflowAt(getBundledWorkflowsPath(), name),
    });
  }
  return lookups;
}

async function getWorkflowDefinition(
  c: Context,
  name: string,
  workingDir: string
): Promise<Response> {
  const installed = await findInstalledWorkflow(name, workingDir);
  if (installed) return c.json(installed);

  for (const lookup of workflowLookups(name, workingDir)) {
    let hit: WorkflowFile | null;
    try {
      hit = await lookup.find();
    } catch (err) {
      if (err instanceof PackagedWorkflowFolderError) {
        return apiError(c, 500, `${lookup.invalidLabel}: ${err.message}`);
      }
      if (!lookup.readFailure) throw err;
      getLog().error({ err, name }, lookup.readFailure.event);
      return apiError(c, 500, lookup.readFailure.message);
    }
    if (!hit) continue;
    if (hit.parsed.error) {
      return apiError(c, 500, `${lookup.invalidLabel}: ${hit.parsed.error.error}`);
    }
    return c.json({
      workflow: hit.parsed.workflow,
      authored: authoredForm(hit.content),
      filename: hit.filename,
      source: lookup.source,
    });
  }
  return apiError(c, 404, `Workflow not found: ${name}`);
}

async function saveWorkflowFile(
  c: Context,
  name: string,
  target: WorkflowTarget,
  definition: z.infer<typeof saveWorkflowBodySchema>['definition']
): Promise<Response> {
  const existing = await findTargetWorkflow(target, name);
  if (existing?.packaged === true && isBundledWorkflowsRoot(target.dir)) {
    return apiError(c, 400, `Cannot overwrite bundled default workflow: ${name}`);
  }
  const filePath = existing?.absolutePath ?? join(target.dir, `${name}.yaml`);
  // The file itself: a write follows a symlinked workflow file.
  if (!(await staysInProjectWorkflows(target, filePath)))
    return apiError(c, 400, OUTSIDE_PROJECT_WORKFLOWS);

  // Serialize over the file on disk so the file keeps its comments and anchors
  let yamlContent: string;
  try {
    yamlContent = serializeWorkflowPreservingText(definition, existing?.content);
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

  const parsed = parseWorkflow(yamlContent, `${name}.yaml`, providerRegistry);
  if (parsed.error) {
    return apiError(c, 400, 'Workflow definition is invalid', parsed.error.error);
  }

  if (yamlContent !== existing?.content) {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, yamlContent, 'utf-8');
  }
  return c.json({
    workflow: parsed.workflow,
    filename: existing?.filename ?? `${name}.yaml`,
    source: target.source,
  });
}

/**
 * Remove both `.yaml` and `.yml` variants (discovery accepts either), so a twin
 * file can't stay active after a reported deletion. True when either existed.
 */
async function unlinkWorkflowFiles(dir: string, name: string): Promise<boolean> {
  let deleted = false;
  for (const ext of ['yaml', 'yml']) {
    try {
      await unlink(join(dir, `${name}.${ext}`));
      deleted = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return deleted;
}

async function deleteWorkflowFiles(
  c: Context,
  name: string,
  target: WorkflowTarget
): Promise<Response> {
  const existing = await findTargetWorkflow(target, name);
  // The folder holding what is removed: removing a link itself never reaches its target.
  const removed =
    existing?.packaged === true ? dirname(existing.absolutePath) : join(target.dir, name);
  if (!(await staysInProjectWorkflows(target, dirname(removed))))
    return apiError(c, 400, OUTSIDE_PROJECT_WORKFLOWS);
  if (existing?.packaged === true) {
    if (isBundledWorkflowsRoot(target.dir)) {
      return apiError(c, 400, `Cannot delete bundled default workflow: ${name}`);
    }
    await rm(removed, { recursive: true });
    return c.json({ deleted: true, name });
  }
  if (await unlinkWorkflowFiles(target.dir, name)) return c.json({ deleted: true, name });
  if (target.source === 'project' && findBundledWorkflow(name) !== null) {
    return apiError(c, 400, `Cannot delete bundled default workflow: ${name}`);
  }
  return apiError(c, 404, `Workflow not found: ${name}`);
}

/** Command names in `dirPath`; a folder that does not exist yet has none. */
async function listCommandNames(dirPath: string): Promise<string[]> {
  try {
    return (await findCommandFiles(dirPath)).map(file => file.commandName);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/** Every command name with the source that defines it: bundled < global < project. */
async function collectCommandSources(
  workingDir: string | undefined
): Promise<Map<string, WorkflowSource>> {
  const commandMap = new Map<string, WorkflowSource>();
  for (const name of Object.keys(BUNDLED_COMMANDS)) commandMap.set(name, 'bundled');

  try {
    for (const name of await listCommandNames(getHomeCommandsPath())) {
      commandMap.set(name, 'global');
    }
  } catch (err) {
    getLog().error({ err }, 'commands.list_home_failed');
  }

  if (!workingDir) return commandMap;
  for (const folder of getCommandFolderSearchPaths()) {
    const dirPath = join(workingDir, folder);
    try {
      for (const name of await listCommandNames(dirPath)) commandMap.set(name, 'project');
    } catch (err) {
      getLog().error({ err, dirPath }, 'commands.list_project_failed');
    }
  }
  return commandMap;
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
      if (error instanceof PackagedWorkflowFolderError) {
        return apiError(c, 500, 'Failed to save workflow', error.message);
      }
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
      if (err instanceof PackagedWorkflowFolderError) {
        return apiError(c, 500, 'Failed to delete workflow', err.message);
      }
      getLog().error({ err, name }, 'workflow.delete_failed');
      return apiError(c, 500, 'Failed to delete workflow');
    }
  });

  // GET /api/commands - List available command names for the workflow node palette
  registerOpenApiRoute(getCommandsRoute, async c => {
    try {
      // Commands keep their optional cwd: without one, the first registered project's.
      const { cwd } = getValidatedQuery(c, commandsQuerySchema);
      let root: string | undefined;
      if (cwd) {
        const project = await resolveProjectRoot(cwd);
        if ('refused' in project) return refuseCwd(c, project.refused);
        root = project.root;
      } else {
        root = (await codebaseDb.listCodebases())[0]?.default_cwd;
      }
      const commandMap = await collectCommandSources(root);
      const commands = Array.from(commandMap.entries()).map(([name, source]) => ({ name, source }));
      return c.json({ commands });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err }, 'commands.list_failed');
      return apiError(c, 500, 'Failed to list commands');
    }
  });
}
