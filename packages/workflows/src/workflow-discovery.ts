/**
 * Workflow discovery - finds and loads workflow YAML files from disk.
 *
 * This module is the discoverWorkflows entry point. Each scope's loading lives in
 * `workflow-discovery/`: the packaged-workflow layout in `pack-layout.ts`, directory
 * loading in `load-dir.ts`, the scopes below in `scopes.ts`, installed packs in
 * `installed.ts`, and include expansion of a scope in `expand-scope.ts`. Parsing one
 * file stays in loader.ts.
 *
 * Scopes (precedence lowest → highest):
 *   1. `bundled` — embedded in the Archon binary (or read from the packs
 *      `bundle-index.json` names, under the app's `.archon/workflows/`, in source mode).
 *   2. `global`  — home-scoped at `~/.archon/workflows/`. Applies to every
 *      repo; discovered automatically (no caller option needed).
 *   3. `project` — repo-local at `<cwd>/.archon/workflows/`.
 *
 * Same-named files at a higher scope override those at lower scopes.
 *
 * Installed workflow packs (`archon plugin add`) are a fourth source outside that
 * precedence: each pack resolves its includes within itself, and only its manifest
 * entrypoints are dispatchable, as `owner/plugin:<entrypoint>`.
 */
import type { WorkflowLoadResult, WorkflowSource } from './schemas';
import {
  DEFAULT_WORKFLOW_SOURCE_CONFIG,
  WorkflowSourceUnavailableError,
  assertCapturedFilesPresent,
  isSourceReadFailure,
  liveSourceRoots,
  loadWorkflowSource,
  workflowSourceConfigForRoots,
  workflowSourceConfigFrom,
  type ConfigWithSourceSettings,
  type WorkflowSourceRoots,
} from './workflow-source';
import type { DiscoveryContext } from './workflow-discovery/context';
import { expandScope } from './workflow-discovery/expand-scope';
import { discoverInstalled } from './workflow-discovery/installed';
import {
  loadBundledScope,
  loadGlobalScope,
  loadProjectScope,
  type ScopeFiles,
} from './workflow-discovery/scopes';
import { getLog } from './workflow-discovery/log';
import { liveFiles } from './workflow-discovery/files';
import { configuredEnvNames } from './workflow-discovery/env-names';
// Re-exported here because this is the module callers already import to discover with.
export type { WorkflowSourceRoots } from './workflow-source';

export { isValidWorkflowFolderSegment } from './packaged-workflow';

/**
 * Discover and load workflows from codebase.
 *
 * Loads three scopes in order (later overrides earlier by filename):
 *   1. Bundled defaults (unless `options.loadDefaults === false`).
 *   2. Home-scoped `~/.archon/workflows/` — classified as `source: 'global'`.
 *      No caller option: every caller gets home-scoped discovery for free.
 *   3. Repo-scoped `<cwd>/.archon/workflows/` — classified as `source: 'project'`.
 *      Skipped when `cwd` is `null` (no project context — e.g. fresh deployment
 *      where no codebase has been registered yet).
 *
 * When running as a compiled binary, bundled defaults are loaded from embedded
 * content. In source/dev mode they're loaded from the filesystem.
 */
export async function discoverWorkflows(
  cwd: string | null,
  options: {
    loadDefaults?: boolean;
    /**
     * Roots to read workflows, commands, and scripts from, when that is not the working
     * directory. An executing run passes the roots of its frozen source capture, so the
     * graph a resume reloads — including any statically included global or bundled
     * workflow — is the one the run started with. Defaults to reading `cwd` live with
     * default settings; `discoverWorkflowsWithConfig` supplies the project's own.
     */
    sourceRoots?: WorkflowSourceRoots;
    /**
     * Names (never values) from `.archon/config.yaml`'s `env:` section, threaded from
     * `discoverWorkflowsWithConfig`, which reads them off the roots.
     */
    envVarNames?: readonly string[];
    /** Continuing a run already admitted; see `ParseContext.admittedRun`. */
    admittedRun?: boolean;
  }
): Promise<WorkflowLoadResult> {
  const roots = options.sourceRoots ?? liveSourceRoots(cwd, DEFAULT_WORKFLOW_SOURCE_CONFIG);
  const context: DiscoveryContext = {
    cwd,
    roots,
    capture:
      roots.kind === 'captured'
        ? await loadWorkflowSource(
            roots.anchor.root,
            roots.anchor.digest,
            roots.anchor.config,
            roots.anchor.key
          )
        : undefined,
    configuredEnvNames: configuredEnvNames(cwd, options.envVarNames),
    allErrors: [],
    admittedRun: options.admittedRun,
    files: liveFiles,
  };
  // Map of filename -> workflow + source + parse warnings, for deduplication.
  // A later scope's `set()` replaces all three together, so a clean project file
  // can never inherit the bundled file's warnings (see ParsedWorkflowFile).
  const workflowsByFile: ScopeFiles = new Map();

  if (options.loadDefaults !== false)
    await labellingErrors(context, 'bundled', () => loadBundledScope(context, workflowsByFile));
  await labellingErrors(context, 'global', () => loadGlobalScope(context, workflowsByFile));
  // Skipped when cwd is null — surfaces bundled + home scopes only, which is the right answer
  // for callers without a project context (e.g. UI listing workflows before any codebase is registered).
  if (cwd === null) return finishDiscovery(context, workflowsByFile, 'no_project_context');
  await labellingErrors(context, 'project', () => loadProjectScope(context, cwd, workflowsByFile));
  return finishDiscovery(context, workflowsByFile);
}

/** Load one scope and label the errors it added to the context with that scope. */
async function labellingErrors<T>(
  context: DiscoveryContext,
  source: WorkflowSource,
  load: () => Promise<T>
): Promise<T> {
  const { allErrors } = context;
  const before = allErrors.length;
  const loaded = await load();
  allErrors.push(...allErrors.splice(before).map(error => ({ ...error, source })));
  return loaded;
}

/**
 * Assemble the catalog: the legacy scopes, then installed entrypoints. A qualified
 * installed name wins over a legacy workflow declaring the same name, so no project or
 * global file can shadow an installed workflow.
 */
async function finishDiscovery(
  context: DiscoveryContext,
  workflowsByFile: ScopeFiles,
  scope?: string
): Promise<WorkflowLoadResult> {
  const { allErrors } = context;
  const verifiedFiles = context.capture?.verifiedFiles;
  const installed = await labellingErrors(context, 'installed', () => discoverInstalled(context));
  for (const [filename, { workflow, source, filePath }] of workflowsByFile) {
    if (installed.reservedNames.has(workflow.name.toLowerCase())) {
      allErrors.push({
        filename: workflow.name,
        path: filePath,
        error: `The ${source} workflow named '${workflow.name}' is not loaded: that name belongs to an installed plugin. Rename it.`,
        errorType: 'validation_error',
        source,
      });
      workflowsByFile.delete(filename);
    }
  }
  // Read before expansion, which drops a file it refuses from the map.
  const placeByFile = new Map(
    [...workflowsByFile].map(([file, { source, filePath }]) => [file, { source, path: filePath }])
  );
  const legacy = await expandScope(context, workflowsByFile);
  allErrors.push(...legacy.errors.map(error => ({ ...error, ...placeByFile.get(error.filename) })));
  await assertCapturedFilesPresent(verifiedFiles);
  const workflows = [...legacy.workflows, ...installed.workflows];
  if (context.roots.kind === 'captured') {
    const failure = allErrors.find(
      error => error.errorType === 'read_error' && isSourceReadFailure(error.cause, verifiedFiles)
    );
    if (failure) {
      throw isSourceReadFailure(failure.cause)
        ? failure.cause
        : new WorkflowSourceUnavailableError(failure.filename, failure.cause);
    }
  }
  getLog().info(
    {
      count: workflows.length,
      errorCount: allErrors.length,
      ...(scope !== undefined ? { scope } : {}),
    },
    'workflows_discovery_completed'
  );
  return { workflows, support: installed.support, errors: allErrors };
}

/**
 * Discover workflows with config-aware default loading.
 *
 * Wraps discoverWorkflows with the standard pattern: without `sourceRoots`, `cwd` is read
 * live under the settings loadConfig supplies. A config that fails to load rejects the
 * discovery with that error, so listing surfaces report it instead of listing with
 * defaults.
 *
 * When `cwd` is `null` (no project context), `loadConfig` is not invoked and the default
 * settings hold. The per-project opt-out is a project-scoped setting; without a project
 * there is no config to read.
 */
export async function discoverWorkflowsWithConfig(
  cwd: string | null,
  loadConfig: (cwd: string) => Promise<ConfigWithSourceSettings>,
  /**
   * Where source is read from, when that is not `cwd`, and the settings that govern it.
   *
   * An executing run passes the roots of its frozen capture; every listing caller omits
   * this and keeps reading the working directory live. The settings ride ON the roots
   * because they decide what those roots mean — which command folder is searched, and
   * whether the bundled scope counts at all — and a resume must use the ones in force
   * when the capture was taken, not the target's.
   */
  sourceRoots?: WorkflowSourceRoots,
  options: { admittedRun?: boolean } = {}
): Promise<WorkflowLoadResult> {
  const roots =
    sourceRoots ??
    liveSourceRoots(
      cwd,
      cwd === null
        ? DEFAULT_WORKFLOW_SOURCE_CONFIG
        : workflowSourceConfigFrom(await loadConfig(cwd))
    );
  const settings = workflowSourceConfigForRoots(roots);
  return discoverWorkflows(cwd, {
    loadDefaults: settings.load_default_workflows,
    envVarNames: settings.env_var_names,
    sourceRoots: roots,
    admittedRun: options.admittedRun,
  });
}
