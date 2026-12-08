import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { rm, writeFile, unlink, mkdir } from 'fs/promises';
import { basename, join, dirname } from 'path';
import { loadConfig, loadRepoConfig } from '@archon/core';
import * as codebaseDb from '@archon/core/db/codebases';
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
  getArchonHome,
} from '@archon/paths';
import { providerRegistry } from '@archon/providers';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { readWorkflowOrigin } from '@archon/workflows/workflow-origin';
import { parseWorkflow } from '@archon/workflows/loader';
import {
  findWorkflowLoadError,
  type WorkflowLoadError,
  type WorkflowLoadResult,
  type WorkflowOrigin,
  type WorkflowWithSource,
} from '@archon/workflows/schemas/workflow';
import { resolveWorkflowName } from '@archon/workflows/router';
import { isValidWorkflowName } from '@archon/workflows/command-validation';
import { validateWorkflowResources, type ValidationIssue } from '@archon/workflows/validator';
import { workflowValidationConfig } from '@archon/workflows/validation-config';
import { BUNDLED_COMMANDS } from '@archon/workflows/defaults';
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

type WorkflowSource = z.infer<typeof workflowSourceSchema>;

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

const getCommandsRoute = createRoute({
  method: 'get',
  path: '/api/commands',
  tags: ['Commands'],
  summary: 'List available command names for the workflow node palette',
  request: { query: cwdQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: commandListResponseSchema } },
      description: 'OK',
    },
    400: jsonError('Bad request'),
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
 * the list shows.
 */
function discover(cwd: string | null): Promise<WorkflowLoadResult> {
  return discoverWorkflowsWithConfig(cwd, loadConfig, providerRegistry);
}

/** What discovery holds for a name: its workflow, its load error, or nothing. */
type WorkflowByName =
  | { kind: 'workflow'; entry: WorkflowWithSource }
  | { kind: 'invalid'; error: WorkflowLoadError }
  | { kind: 'missing' };

function workflowByName(result: WorkflowLoadResult, name: string): WorkflowByName {
  const hit = resolveWorkflowName(
    name,
    result.workflows.map(entry => entry.workflow)
  );
  const entry = hit && result.workflows.find(candidate => candidate.workflow === hit);
  if (entry) return { kind: 'workflow', entry };
  const error = findWorkflowLoadError(result.errors, name);
  return error ? { kind: 'invalid', error } : { kind: 'missing' };
}

/** Where discovery read `entry`. Discovery sets it on every workflow it loads. */
function originOf(entry: WorkflowWithSource): WorkflowOrigin {
  if (entry.origin === undefined) {
    throw new Error(`Discovered workflow '${entry.workflow.name}' has no origin`);
  }
  return entry.origin;
}

/**
 * A workflow this Archon build ships: GET presents it as `bundled`, and PUT and DELETE
 * never change it. In Archon's own source checkout the project's workflow folder is the
 * bundled root, so discovery lists the shipped packs as `project`; their files are still
 * the build's, not the operator's.
 */
function isShipped(entry: WorkflowWithSource): boolean {
  if (entry.source === 'bundled') return true;
  const origin = originOf(entry);
  return (
    entry.workflow.pack !== undefined &&
    origin.kind === 'file' &&
    isPathInside(getBundledWorkflowsPath(), origin.path)
  );
}

type FileOrigin = Extract<WorkflowOrigin, { kind: 'file' }>;

/** The file a PUT or DELETE may change: a workflow discovery found in the target's own scope. */
function targetFile(entry: WorkflowWithSource, target: WorkflowTarget): FileOrigin | undefined {
  if (entry.source !== target.source) return undefined;
  const origin = originOf(entry);
  // Project and home workflows are always read from a file; only bundled ones are embedded.
  if (origin.kind !== 'file') {
    throw new Error(`Workflow '${entry.workflow.name}' of a user scope has no file`);
  }
  return origin;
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

function workflowListEntry(ws: WorkflowWithSource): Record<string, unknown> {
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

/**
 * Where a PUT writes. A workflow of the target scope is updated in its own file. Any other
 * name gets a new file in the target scope: one discovery does not know is `<name>.yaml`;
 * one another scope holds keeps that workflow's file name, because discovery keys every
 * scope by bare file name and a higher scope's file of that name overrides it. A different
 * name would leave both files declaring the name, which discovery refuses as a duplicate.
 */
type SaveDestination =
  | { kind: 'update'; file: FileOrigin; content: string }
  | { kind: 'create'; filename: string; path: string };

async function saveDestination(
  found: WorkflowByName,
  target: WorkflowTarget,
  name: string
): Promise<SaveDestination> {
  const entry = found.kind === 'workflow' ? found.entry : undefined;
  const file = entry && targetFile(entry, target);
  if (file) return { kind: 'update', file, content: await readWorkflowOrigin(file) };
  const filename = entry ? basename(originOf(entry).relativePath) : `${name}.yaml`;
  return { kind: 'create', filename, path: join(target.dir, filename) };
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
async function writeSaved(destination: SaveDestination, yaml: string): Promise<boolean> {
  if (destination.kind === 'update') {
    if (yaml !== destination.content) await writeFile(destination.file.path, yaml, 'utf-8');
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

async function saveWorkflowFile(
  c: Context,
  name: string,
  target: WorkflowTarget,
  definition: z.infer<typeof saveWorkflowBodySchema>['definition']
): Promise<Response> {
  const found = workflowByName(await discover(target.discoveryCwd), name);
  if (found.kind === 'invalid') {
    return apiError(c, 500, 'Failed to save workflow', found.error.error);
  }
  if (found.kind === 'workflow' && found.entry.source === target.source && isShipped(found.entry)) {
    return apiError(c, 400, `Cannot overwrite bundled default workflow: ${name}`);
  }
  const destination = await saveDestination(found, target, name);
  const yaml = serializeForSave(
    c,
    name,
    definition,
    destination.kind === 'update' ? destination.content : undefined
  );
  if (yaml instanceof Response) return yaml;

  const parsed = parseWorkflow(yaml, `${name}.yaml`, providerRegistry);
  if (parsed.error) {
    return apiError(c, 400, 'Workflow definition is invalid', parsed.error.error);
  }
  const filename =
    destination.kind === 'update' ? destination.file.relativePath : destination.filename;
  if (!(await writeSaved(destination, yaml))) {
    return apiError(c, 409, `Cannot create workflow '${name}': ${filename} already exists`);
  }
  return c.json({ workflow: parsed.workflow, filename, source: target.source });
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
  const file = targetFile(entry, target);
  if (file === undefined) return apiError(c, 404, `Workflow not found: ${name}`);
  // A packaged workflow is its whole `<pack>/<workflow>/` folder.
  if (entry.workflow.pack !== undefined) await rm(dirname(file.path), { recursive: true });
  else await unlink(file.path);
  return c.json({ deleted: true, name });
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

  // GET /api/commands - List available command names for the workflow node palette
  registerOpenApiRoute(getCommandsRoute, async c => {
    try {
      const workingDir = await resolveWorkingDir(c.req.query('cwd'));
      if (!workingDir.valid) return apiError(c, 400, INVALID_CWD);
      const commandMap = await collectCommandSources(workingDir.path);
      const commands = Array.from(commandMap.entries()).map(([name, source]) => ({ name, source }));
      return c.json({ commands });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err }, 'commands.list_failed');
      return apiError(c, 500, 'Failed to list commands');
    }
  });
}
