import { tellOperator } from '@archon/paths/operator-warning';
import { basename, join, resolve } from 'path';
import * as archonPaths from '@archon/paths';
import type { WorkflowLoadError } from '../schemas';
import {
  BUNDLED_WORKFLOWS,
  BUNDLED_WORKFLOW_OWNERS,
  BUNDLED_WORKFLOW_PATHS,
  isBinaryBuild,
  type BundledWorkflowOwner,
} from '../defaults/bundled-defaults';
import {
  collectInstalledBundleSources,
  readBundleContent,
  type BundleSourceFile,
} from '../defaults/bundle-inventory';
import { parseWorkflow, type ParseContext, type ParseResult } from '../loader';
import {
  embeddedPackSchemas,
  loadPackSchemas,
  warnUnusableSchemas,
  type PackSchemaCatalog,
} from '../pack-schemas';
import { embeddedPackFiles } from '../pack-file-source';
import { directoryPackFiles } from '../pack-files';
import { PACK_DECLARATION_PATH } from '../packaged-workflow';
import { PackSettingsError, parsePackDeclaration, type PackDeclaration } from '../pack-settings';
import type { DiscoveryContext } from './context';
import {
  addPackToScope,
  loadPackagedWorkflowsFromDir,
  loadPackWorkflowAt,
  loadScopeDirectory,
  loadWorkflowsFromDir,
  mergeScopeResults,
  parsedWorkflowFile,
  type DirLoadResult,
  type PackLoad,
  type PackWorkflowFile,
  type ParsedWorkflowFile,
  type ScopeFile,
  type WorkflowParseContext,
} from './load-dir';
import { isYamlFile, readPackWorkflowFolders } from './pack-layout';
import {
  AmbiguousSourcePackError,
  packCopyView,
  sourcePackFolder,
  type SourcePackFolder,
} from '../workflow-source/source-pack';
import type { PackCopy } from '../workflow-source/roots';
import { isPublishedAs, listInstalledPacks } from '../workflow-source/installed-packs';
import type { PublishedPackIdentity } from '../schemas/pack-settings';
import { PLUGIN_MANIFEST_FILE } from '@archon/plugin-manifest';
import { fileExists, type WorkflowFiles } from './files';
import { getLog } from './log';

/** Workflows by filename; a higher scope's file replaces a lower scope's of the same name. */
export type ScopeFiles = Map<string, ScopeFile>;

function accessError(filename: string, error: unknown): WorkflowLoadError {
  return {
    filename,
    error: (error as NodeJS.ErrnoException).message,
    errorType: 'read_error',
    cause: error,
  };
}

/**
 * Bundled defaults. A captured run loads the bundled workflows IT froze — including in a
 * binary, where the capture wrote the embedded constants out as files. That is what lets
 * a paused run resume across an upgrade instead of failing on unverifiable bundled bytes.
 */
export async function loadBundledScope(
  context: DiscoveryContext,
  files: ScopeFiles
): Promise<void> {
  if (isBinaryBuild() && context.roots.kind === 'live') {
    getLog().debug('loading_bundled_default_workflows');
    const bundledResult = loadEmbeddedWorkflows(context);
    for (const [filename, parsed] of bundledResult.workflows) {
      files.set(filename, { ...parsed, source: 'bundled' });
    }
    context.allErrors.push(...bundledResult.errors);
    getLog().info({ count: bundledResult.workflows.size }, 'bundled_default_workflows_loaded');
    return;
  }

  // Bun: load from filesystem (development mode)
  const appWorkflowsPath = context.roots.bundledWorkflows;
  getLog().debug({ appWorkflowsPath }, 'loading_app_default_workflows');
  try {
    const appResult =
      context.roots.kind === 'live'
        ? await loadLiveBundle(context, appWorkflowsPath)
        : await loadCapturedBundle(context, appWorkflowsPath);
    for (const [filename, parsed] of appResult.workflows) {
      files.set(filename, { ...parsed, source: 'bundled' });
    }
    if (appResult.errors.length > 0) {
      getLog().warn(
        {
          errorCount: appResult.errors.length,
          errors: appResult.errors.map(({ filename, errorType }) => ({ filename, errorType })),
        },
        'app_default_workflow_errors'
      );
      context.allErrors.push(...appResult.errors);
    }
    getLog().info({ count: appResult.workflows.size }, 'app_default_workflows_loaded');
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (context.roots.kind === 'live' || err.code !== 'ENOENT') {
      getLog().warn({ err, appWorkflowsPath }, 'app_defaults_access_error');
      context.allErrors.push(accessError(appWorkflowsPath, error));
    } else {
      getLog().debug({ appWorkflowsPath }, 'app_defaults_directory_not_found');
    }
  }
}

/**
 * Parse one bundled workflow. A packaged one gets its pack, with the settings that
 * `declaration` (the pack's `.pack/pack.yaml` text, undefined when it ships none) declares.
 * An invalid declaration fails every workflow of the pack, as it does for a pack folder.
 */
export function parseBundledWorkflow(
  context: ParseContext,
  content: string,
  filename: string,
  owner: BundledWorkflowOwner | undefined,
  /** The pack's declaration text and schemas, when read from its folder; else the embedded pack's. */
  resources?: BundledPackResources
): ParseResult {
  if (owner === undefined) return parseWorkflow(content, filename, context);
  const { declaration, schemas } = resources ?? embeddedPackResources(owner.pack);
  let declared: PackDeclaration;
  try {
    declared =
      declaration === undefined
        ? {}
        : parsePackDeclaration(declaration, `${owner.pack}/${PACK_DECLARATION_PATH}`);
  } catch (error) {
    if (!(error instanceof PackSettingsError)) throw error;
    return {
      workflow: null,
      error: { filename, error: error.message, errorType: 'validation_error' },
    };
  }
  const { warnings = [], groups: _layout, ...settings } = declared;
  const parsed = parseWorkflow(content, filename, context, {
    pack: { key: owner.pack, source: 'bundled', ...settings },
    schemas,
  });
  return parsed.workflow ? { ...parsed, warnings: [...parsed.warnings, ...warnings] } : parsed;
}

/**
 * Load bundled default workflows (for binary distribution).
 *
 * Note: Bundled workflows are embedded at compile time and should ALWAYS be valid.
 * Parse failures indicate a build-time corruption and are logged as errors.
 */
function loadEmbeddedWorkflows(context: WorkflowParseContext): DirLoadResult {
  const workflows = new Map<string, ParsedWorkflowFile>();
  const errors: WorkflowLoadError[] = [];

  const packs = new Map<string, BundledPackResources>();
  for (const [name, content] of Object.entries(BUNDLED_WORKFLOWS)) {
    const path = BUNDLED_WORKFLOW_PATHS[name];
    if (path === undefined) throw new Error(`Bundled workflow "${name}" has no source path.`);
    const filename = basename(path);
    const owner = BUNDLED_WORKFLOW_OWNERS[name];
    let pack = owner === undefined ? undefined : packs.get(owner.pack);
    if (pack === undefined && owner !== undefined) {
      pack = embeddedPackResources(owner.pack);
      warnUnusableSchemas(owner.pack, pack.schemas);
      packs.set(owner.pack, pack);
    }
    const result = parseBundledWorkflow(context, content, filename, owner, pack);
    if (!result.workflow) {
      // Bundled workflows should ALWAYS be valid - this indicates a build-time error
      getLog().error({ filename }, 'bundled_workflow_parse_failed');
      errors.push(result.error);
      continue;
    }
    workflows.set(
      filename,
      parsedWorkflowFile(
        result.workflow,
        result.warnings,
        undefined,
        owner && { source: 'bundled', ...owner }
      )
    );
    getLog().debug({ workflowName: result.workflow.name }, 'bundled_workflow_loaded');
  }
  return { workflows, errors };
}

/** The packs this build ships, read from the app's workflow folder in source mode. */
async function loadLiveBundle(
  context: WorkflowParseContext,
  appWorkflowsPath: string
): Promise<DirLoadResult> {
  const result: DirLoadResult = { workflows: new Map(), errors: [] };
  const sources = (await collectInstalledBundleSources(appWorkflowsPath)) ?? [];
  const packs = new Map<string, BundledPackResources>();
  for (const file of sources) {
    if (file.kind !== 'workflow') continue;
    const filename = basename(file.sourcePath);
    let pack = packs.get(file.owner.pack);
    if (pack === undefined) {
      pack = await livePackResources(appWorkflowsPath, sources, file.owner.pack);
      packs.set(file.owner.pack, pack);
    }
    const parsed = parseBundledWorkflow(
      context,
      await readBundleContent(file),
      filename,
      file.owner,
      pack
    );
    if (!parsed.workflow) {
      result.errors.push(parsed.error);
      continue;
    }
    result.workflows.set(
      filename,
      parsedWorkflowFile(parsed.workflow, parsed.warnings, resolve(file.sourcePath), {
        source: 'bundled',
        ...file.owner,
      })
    );
  }
  return result;
}

/** A bundled pack's settings declaration text, and its schemas read through the pack lookup. */
interface BundledPackResources {
  readonly declaration: string | undefined;
  readonly schemas: PackSchemaCatalog;
}

function embeddedPackResources(pack: string): BundledPackResources {
  const files = embeddedPackFiles(pack);
  return { declaration: files.files[PACK_DECLARATION_PATH], schemas: embeddedPackSchemas(files) };
}

async function livePackResources(
  root: string,
  sources: readonly BundleSourceFile[],
  pack: string
): Promise<BundledPackResources> {
  const declarationFile = sources.find(
    file =>
      file.kind === 'pack-file' && file.pack === pack && file.packPath === PACK_DECLARATION_PATH
  );
  const schemas = await loadPackSchemas(directoryPackFiles(join(root, pack)));
  warnUnusableSchemas(pack, schemas);
  return {
    declaration: declarationFile ? await readBundleContent(declarationFile) : undefined,
    schemas,
  };
}

/** A capture's inventory belongs to that run, including packs no longer shipped. */
async function loadCapturedBundle(
  context: WorkflowParseContext,
  appWorkflowsPath: string
): Promise<DirLoadResult> {
  await context.files.access(appWorkflowsPath);
  // A capture taken by a build that still shipped flat defaults holds them here.
  const appDefaultsPath = join(appWorkflowsPath, 'defaults');
  return mergeScopeResults(
    await loadWorkflowsFromDir(context, appDefaultsPath),
    await loadPackagedWorkflowsFromDir(context, appWorkflowsPath, 'bundled')
  );
}

/**
 * Home-scoped workflows from `~/.archon/workflows/`. No caller option — discovery is
 * responsible for surfacing home-scoped content everywhere.
 */
export async function loadGlobalScope(context: DiscoveryContext, files: ScopeFiles): Promise<void> {
  const homeWorkflowPath = context.roots.globalWorkflows;
  getLog().debug({ homeWorkflowPath }, 'searching_home_workflows');
  try {
    await context.files.access(homeWorkflowPath);
    const homeResult = await loadScopeDirectory(
      context,
      homeWorkflowPath,
      homeWorkflowPath,
      'global'
    );
    for (const [filename, parsed] of homeResult.workflows) {
      if (files.has(filename)) {
        getLog().debug({ filename }, 'home_workflow_overrides_bundled');
      }
      files.set(filename, { ...parsed, source: 'global' });
    }
    context.allErrors.push(...homeResult.errors);
    getLog().info({ count: homeResult.workflows.size }, 'home_workflows_loaded');
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== 'ENOENT') {
      getLog().warn({ err, homeWorkflowPath }, 'home_workflows_access_error');
      context.allErrors.push(accessError(homeWorkflowPath, error));
    } else {
      getLog().debug({ homeWorkflowPath }, 'home_workflows_not_found');
    }
  }
}

/**
 * The repo's workflow folder, which overrides bundled and home scope by exact filename.
 * A missing folder is no project workflows; any other access failure rejects discovery.
 *
 * A source that is itself a pack folder (`sourcePackFolder`) adds that pack to the project
 * scope under its manifest name. A capture freezes such a folder whole as its project
 * root, so live and captured roots read it the same way.
 */
export async function loadProjectScope(
  context: DiscoveryContext,
  cwd: string,
  files: ScopeFiles
): Promise<void> {
  const projectRoot = context.roots.project ?? cwd;
  const [workflowFolder] = archonPaths.getWorkflowFolderSearchPaths();
  const workflowPath = join(projectRoot, workflowFolder);
  getLog().debug({ workflowPath }, 'searching_repo_workflows');

  const repoResult = await loadRepoWorkflows(context, workflowPath);
  await addSourcePack(context, projectRoot, repoResult);

  // Repo workflows override bundled AND home scope by exact filename match. A file read
  // from here is `project`, even when its name matches a bundled one: `--workflow-source`
  // admission and dispatch provenance trust this label to say where the bytes came from.
  for (const [filename, parsed] of repoResult.workflows) {
    const existing = files.get(filename);
    if (existing) {
      getLog().debug(
        { filename, overriddenSource: existing.source },
        'repo_workflow_overrides_lower_scope'
      );
    }
    files.set(filename, { ...parsed, source: 'project' });
  }

  // Surface repo workflow errors to users (these are actionable)
  context.allErrors.push(...repoResult.errors);
  await warnDeprecatedRepoDefaults(context.files, join(workflowPath, 'defaults'));
}

async function loadRepoWorkflows(
  context: DiscoveryContext,
  workflowPath: string
): Promise<DirLoadResult> {
  try {
    await context.files.access(workflowPath);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== 'ENOENT') {
      throw error;
    }
    getLog().debug({ workflowPath }, 'workflow_folder_not_found');
    return { workflows: new Map(), errors: [] };
  }
  return loadScopeDirectory(context, workflowPath, workflowPath, 'project');
}

/**
 * Merge the pack the source folder is into the project scope's files. A pack folder that
 * cannot be read, or that also holds a nested copy of itself, is a load error, and no
 * workflow of that pack loads from either copy. When the roots carry the files a run copies
 * (`packCopy`), the pack is read as that copy, and what the run leaves out is a load error.
 */
async function addSourcePack(
  context: DiscoveryContext,
  projectRoot: string,
  into: DirLoadResult
): Promise<void> {
  let pack: SourcePackFolder | null;
  try {
    pack = await sourcePackFolder(projectRoot, context.files);
  } catch (error) {
    into.errors.push({
      filename: join(projectRoot, PLUGIN_MANIFEST_FILE),
      error: (error as Error).message,
      errorType: 'read_error',
      cause: error,
    });
    if (error instanceof AmbiguousSourcePackError) {
      for (const [filename, parsed] of into.workflows) {
        if (parsed.workflow.pack?.key === error.packName) into.workflows.delete(filename);
      }
    }
    return;
  }
  if (pack === null) return;
  getLog().debug({ pack: pack.name, packDir: pack.dir }, 'source_pack_folder_found');
  const copied = await asRunCopies(context, pack);
  if (copied.rootFiles.length > 0) {
    into.errors.push(...copied.rootFiles);
    return;
  }
  const packaged: DirLoadResult = { workflows: new Map(), errors: [...copied.workflows] };
  const read = { ...context, files: copied.files };
  const files = await addPackToScope(read, packaged, new Set(), {
    name: pack.name,
    path: pack.dir,
    source: 'project',
    ...(pack.owner !== undefined
      ? { published: await publishedIdentity(context, pack.owner, pack.name) }
      : {}),
  });
  packaged.errors.push(...entrypointErrors(pack, files, copied.workflows));
  mergeScopeResults(into, packaged);
}

/**
 * As `plugin add` and an installed pack do, a declared entrypoint the pack layout does not
 * load is an error, so local validation fails where installing would. One `leftOut` already
 * names is reported once.
 */
function entrypointErrors(
  pack: SourcePackFolder,
  files: readonly PackWorkflowFile[],
  leftOut: readonly WorkflowLoadError[]
): WorkflowLoadError[] {
  const known = new Set([
    ...files.map(file => `${file.folder}/${file.filename}`),
    ...leftOut.map(({ filename }) => filename),
  ]);
  return Object.entries(pack.entrypoints)
    .filter(([, path]) => !known.has(path))
    .map(([entry, path]) => ({
      filename: path,
      error: `Entrypoint '${entry}' in ${PLUGIN_MANIFEST_FILE} names ${path}, which did not load as a workflow of pack '${pack.name}'.`,
      errorType: 'validation_error',
    }));
}

/**
 * The reads of the pack folder, as a run's copy of it when the roots carry one (`packCopy`),
 * and the load errors of the pack's root files and workflows that copy leaves out.
 */
async function asRunCopies(
  context: DiscoveryContext,
  pack: SourcePackFolder
): Promise<{
  files: WorkflowFiles;
  rootFiles: readonly WorkflowLoadError[];
  workflows: readonly WorkflowLoadError[];
}> {
  const copy = context.roots.kind === 'live' ? context.roots.packCopy : undefined;
  if (copy === undefined) return { files: context.files, rootFiles: [], workflows: [] };
  return {
    files: packCopyView(context.files, copy),
    rootFiles: await rootFilesLeftOut(context, pack, copy),
    workflows: await workflowsLeftOut(context, pack, copy),
  };
}

/**
 * A load error for the pack's manifest and its `.pack/pack.yaml`, when it is on disk but not
 * in a run's `copy`: without it a run does not read the folder as the pack it is here.
 */
async function rootFilesLeftOut(
  context: DiscoveryContext,
  pack: SourcePackFolder,
  copy: PackCopy
): Promise<WorkflowLoadError[]> {
  const errors: WorkflowLoadError[] = [];
  for (const path of [PLUGIN_MANIFEST_FILE, PACK_DECLARATION_PATH]) {
    const file = join(pack.dir, path);
    if (!copy.holds(file) && (await fileExists(context.files, file)))
      errors.push(leftOutError(pack, path));
  }
  return errors;
}

/**
 * A load error for each workflow on disk in the pack folder that a run's `copy` does not hold.
 * A YAML file that is no valid workflow is not named: an ignored folder may hold any YAML.
 */
async function workflowsLeftOut(
  context: DiscoveryContext,
  pack: SourcePackFolder,
  copy: PackCopy
): Promise<WorkflowLoadError[]> {
  const listing = await readPackWorkflowFolders(context.files, pack.dir, pack.name);
  // The pack's own load reads the same folder and reports this error.
  if ('error' in listing) return [];
  const load: PackLoad = { ...context, pack: pack.name, source: 'project', label: pack.name };
  const errors: WorkflowLoadError[] = [];
  for (const entry of listing.folders) {
    if (entry.kind !== 'workflow' || copy.holds(join(entry.path, entry.filename))) continue;
    const loaded = await loadPackWorkflowAt(load, pack.dir, entry.folder, entry.filename);
    if (loaded === undefined || !('parsed' in loaded)) continue;
    const workflowName = loaded.parsed.workflow.name;
    errors.push({ ...leftOutError(pack, `${entry.folder}/${entry.filename}`), workflowName });
  }
  return errors;
}

/** Why a check of a pack folder does not see the file at `path`, and what to do about it. */
export function gitIgnoredMessage(path: string): string {
  return `Git ignores ${path}, so a run of this folder leaves it out. Remove the ignore rule, or add the file with git add -f.`;
}

/** The error of a file, by pack-relative path, that Git ignores. */
function leftOutError(pack: SourcePackFolder, filename: string): WorkflowLoadError {
  return {
    filename,
    error: gitIgnoredMessage(join(pack.dir, filename)),
    errorType: 'validation_error',
  };
}

/**
 * The `<owner>/<name>` a source pack folder declares, with the owner spelled as an installed
 * copy's receipt spells it (`isPublishedAs`), so the installed pack's settings file carries
 * the receipt's spelling. The installer allows one pack per owner and name, ignoring case, so
 * at most one matches. Listing errors are discovery's to report with the installed scope.
 */
async function publishedIdentity(
  context: DiscoveryContext,
  owner: string,
  name: string
): Promise<PublishedPackIdentity> {
  const { packs } = await listInstalledPacks(context.roots.installed);
  const installed = packs.find(pack => isPublishedAs({ owner, name }, pack));
  return { owner: installed?.owner ?? owner, name };
}

/** Warn about deprecated non-prefixed defaults in the repo's defaults folder. */
async function warnDeprecatedRepoDefaults(
  files: WorkflowFiles,
  repoDefaultsPath: string
): Promise<void> {
  try {
    await files.access(repoDefaultsPath);
    const defaultEntries = await files.readdir(repoDefaultsPath);
    const oldDefaults = defaultEntries.filter(f => isYamlFile(f) && !f.startsWith('archon-'));
    if (oldDefaults.length > 0) {
      getLog().warn(
        { count: oldDefaults.length, repoDefaultsPath, hint: `rm -rf "${repoDefaultsPath}"` },
        'deprecated_workflow_defaults_found'
      );
      tellOperator(
        `${repoDefaultsPath} holds copies of old bundled workflows, which are no longer read. Remove it: rm -rf "${repoDefaultsPath}"`
      );
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== 'ENOENT') {
      getLog().warn({ err, repoDefaultsPath }, 'deprecated_defaults_check_failed');
      tellOperator(
        `${repoDefaultsPath} could not be checked for old bundled workflows: ${err.message}`
      );
    }
    // ENOENT (not found) is expected - no defaults folder exists
  }
}
