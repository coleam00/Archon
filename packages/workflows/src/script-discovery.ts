/**
 * Discover shared scripts and workflow-local packaged scripts.
 *
 * Shared scripts from `.archon/scripts/` are keyed by filename without an
 * extension. Packaged scripts live under each workflow folder of a pack,
 * `.archon/workflows/<pack>/[<group>/]<workflow>/scripts/`, and receive owner-qualified
 * internal keys. A pack's own shared scripts, under `<pack>/.shared/scripts/`,
 * are registered under every workflow of the pack that has no script of that
 * name, so a lookup by a workflow's qualified key finds its own script first
 * and the pack's shared one otherwise. Runtime is inferred from the extension:
 * .ts/.js -> bun, .py -> uv.
 */
import { mkdir, readdir, rename, rm, stat, writeFile } from 'fs/promises';
import { createHash, randomUUID } from 'crypto';
import { join, basename, dirname, extname } from 'path';
import { createLogger, getArchonHome } from '@archon/paths';
import { BUNDLED_SCRIPT_PACKS, isBinaryBuild } from './defaults/bundled-defaults';
import { collectInstalledBundleSources } from './defaults/bundle-inventory';
import {
  listInstalledPacks,
  DEFAULT_WORKFLOW_SOURCE_CONFIG,
  liveSourceRoots,
  loadablePackFolder,
  type WorkflowSourceRoots,
} from './workflow-source';
import type { PackCopy } from './workflow-source/roots';
import { packCopyView } from './workflow-source/source-pack';
import {
  formatPackagedResourceReference,
  isValidWorkflowFolderSegment,
  PACK_SHARED_SCRIPTS_PATH,
  parsePackagedResourceReference,
  unqualifiedResourceName,
} from './packaged-workflow';
import { liveFiles } from './workflow-discovery/files';
import { isReservedScopeDirName, readPackWorkflowFolders } from './workflow-discovery/pack-layout';
import type { ExecNode, WorkflowSource } from './schemas';
import { extensionsForRuntime, getRuntimeForExtension, type ScriptRuntime } from './script-runtime';

/** Normalize path separators to forward slashes for cross-platform consistency */
function normalizeSep(p: string): string {
  return p.replaceAll('\\', '/');
}

/** Lazy-initialized logger */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.script-discovery');
  return cachedLog;
}

export type { ScriptRuntime } from './script-runtime';

/** A discovered script with its metadata */
export interface ScriptDefinition {
  name: string;
  path: string;
  runtime: ScriptRuntime;
}

export type NamedScriptResolution =
  | { readonly ok: true; readonly script: ScriptDefinition }
  | { readonly ok: false; readonly reason: 'not_found' }
  | { readonly ok: false; readonly reason: 'runtime_mismatch'; readonly message: string };

/** How to satisfy a declared runtime instead of changing it. */
function runtimeFix(runtime: ExecNode['runtime']): string {
  if (runtime === 'sh') return 'write the body under bash:';
  return `name a ${extensionsForRuntime(runtime).join(' or ')} script`;
}

/**
 * The one resolution of a named `script:` reference, shared by the loader, `archon
 * validate`, dry run and the executor so all four accept and refuse the same node with
 * the same words. A file's extension decides how it runs, so a node whose declared
 * `runtime` disagrees with it is refused rather than run under the file's runtime.
 * `node` is omitted for an agent tool, which declares no runtime.
 */
export function resolveNamedScript(
  scripts: ReadonlyMap<string, ScriptDefinition>,
  name: string,
  node?: Pick<ExecNode, 'id' | 'runtime'>
): NamedScriptResolution {
  const script = scripts.get(name);
  if (script === undefined) return { ok: false, reason: 'not_found' };
  if (node === undefined || node.runtime === script.runtime) return { ok: true, script };
  const shown = unqualifiedResourceName(name);
  return {
    ok: false,
    reason: 'runtime_mismatch',
    message:
      `Node '${node.id}' declares runtime '${node.runtime}', but named script '${shown}' is ` +
      `${basename(script.path)}, which runs with '${script.runtime}'. Set the node's runtime ` +
      `to '${script.runtime}', or ${runtimeFix(node.runtime)}.`,
  };
}

/** One folder holds two scripts of one name, so the name resolves to neither. */
export class DuplicateScriptNameError extends Error {}

/**
 * Maximum subfolder depth we descend into when scanning scripts.
 *
 * `1` matches the workflows/commands convention: allow one level of
 * grouping (e.g. `.archon/scripts/triage/foo.ts`) but no nested folders.
 * We stop at 1 deliberately — deeper nesting has never been part of the
 * documented convention and adds no organizational value, just routing
 * ambiguity when two basenames collide across folders.
 */
const MAX_SCRIPT_DISCOVERY_DEPTH = 1;

/** What one discovery selects, passed through every folder it reads. */
interface ScriptScan {
  /** Only these scripts; all when omitted. */
  readonly requestedNames?: ReadonlySet<string>;
  /** Told of each path that is not there. */
  readonly onMissing?: (path: string, error: unknown) => void;
  /** The source pack's files a run copies; the others count as absent. */
  readonly packCopy?: PackCopy;
}

function selectedScriptRuntime(
  entry: string,
  requestedNames?: ReadonlySet<string>
): ScriptRuntime | undefined {
  const ext = extname(entry);
  if (requestedNames && !requestedNames.has(basename(entry, ext))) return undefined;
  return getRuntimeForExtension(ext);
}

async function readScriptEntries(
  dirPath: string,
  { requestedNames, onMissing, packCopy }: ScriptScan
): Promise<string[]> {
  try {
    const entries = requestedNames
      ? (await readdir(dirPath, { withFileTypes: true }))
          .filter(
            entry =>
              entry.isDirectory() ||
              entry.isSymbolicLink() ||
              selectedScriptRuntime(entry.name, requestedNames)
          )
          .map(entry => entry.name)
      : await readdir(dirPath);
    return packCopy ? entries.filter(entry => packCopy.holds(join(dirPath, entry))) : entries;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      onMissing?.(dirPath, error);
      getLog().debug({ dirPath }, 'script_directory_not_found');
      return [];
    }
    getLog().warn({ err, dirPath }, 'script_directory_read_error');
    throw error;
  }
}

async function inspectScriptEntry(
  entryPath: string,
  runtime: ScriptRuntime | undefined,
  onMissing?: (path: string, error: unknown) => void
) {
  try {
    return await stat(entryPath);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      onMissing?.(entryPath, error);
      return undefined;
    }
    // A failure on the selected script must surface: skipping it would report the
    // script as missing. Any other entry (an unrelated or looping link) is not this
    // lookup's concern and must not invalidate it.
    if (runtime) {
      getLog().warn({ err, entryPath }, 'script_file_stat_error');
      throw error;
    }
    getLog().debug({ err, entryPath }, 'script_unrelated_entry_stat_skipped');
    return undefined;
  }
}

/**
 * Scan a directory for script files, descending at most `MAX_SCRIPT_DISCOVERY_DEPTH`
 * folders deep. Skips files with unknown extensions. Throws on duplicate script names.
 *
 * With `requestedNames`, only those scripts are selected. Groups are still traversed,
 * including links whose target kind is known only after `stat`.
 */
async function scanScriptDir(
  dirPath: string,
  scripts: Map<string, ScriptDefinition>,
  scan: ScriptScan,
  depth = 0
): Promise<void> {
  const entries = await readScriptEntries(dirPath, scan);

  for (const entry of entries) {
    const entryPath = join(dirPath, entry);
    const runtime = selectedScriptRuntime(entry, scan.requestedNames);

    const entryStat = await inspectScriptEntry(entryPath, runtime, scan.onMissing);
    if (entryStat === undefined) continue;

    if (entryStat.isDirectory()) {
      // 1-depth cap: allow one level of grouping (e.g. `.archon/scripts/triage/foo.ts`)
      // but stop there. Matches the workflows/commands convention — no nested folders.
      if (depth >= MAX_SCRIPT_DISCOVERY_DEPTH) continue;
      await scanScriptDir(entryPath, scripts, scan, depth + 1);
      continue;
    }

    if (!runtime) {
      getLog().debug({ entryPath }, 'script_entry_skipped');
      continue;
    }

    const name = basename(entry, extname(entry));

    const existing = scripts.get(name);
    if (existing !== undefined) {
      throw new DuplicateScriptNameError(
        `Duplicate script name "${name}": found "${existing.path}" and "${entryPath}". ` +
          'Script names must be unique across extensions.'
      );
    }

    scripts.set(name, { name, path: normalizeSep(entryPath), runtime });
    getLog().debug({ name, runtime, entryPath }, 'script_loaded');
  }
}

/**
 * Discover scripts from a directory (expected to be .archon/scripts/ or equivalent).
 * Returns a Map of script name -> ScriptDefinition.
 * Throws if duplicate script names are found across different extensions within the directory.
 * Returns an empty Map if the directory does not exist.
 */
export async function discoverScripts(
  dir: string,
  requestedNames?: ReadonlySet<string>,
  onMissing?: (path: string, error: unknown) => void
): Promise<Map<string, ScriptDefinition>> {
  return scanScripts(dir, { requestedNames, onMissing });
}

async function scanScripts(dir: string, scan: ScriptScan): Promise<Map<string, ScriptDefinition>> {
  const scripts = new Map<string, ScriptDefinition>();
  await scanScriptDir(dir, scripts, scan);
  getLog().info({ count: scripts.size, dir }, 'scripts_discovery_completed');
  return scripts;
}

async function isPackagedDirectory(
  path: string,
  onMissing?: (path: string, error: unknown) => void
): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      onMissing?.(path, error);
      return false;
    }
    throw new Error(`Failed to inspect packaged workflow pack "${path}": ${err.message}`, {
      cause: err,
    });
  }
}

async function discoverPackagedScripts(
  workflowsRoot: string,
  source: WorkflowSource,
  scan: ScriptScan
): Promise<Map<string, ScriptDefinition>> {
  const { requestedNames, onMissing } = scan;
  const scripts = new Map<string, ScriptDefinition>();
  let packs: string[];
  try {
    packs = await readdir(workflowsRoot);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      onMissing?.(workflowsRoot, error);
      return scripts;
    }
    throw error;
  }

  for (const pack of packs) {
    if (isReservedScopeDirName(pack)) continue;
    if (!isValidWorkflowFolderSegment(pack)) continue;
    if (
      requestedNames &&
      ![...requestedNames].some(name => {
        const ref = parsePackagedResourceReference(name);
        return ref?.owner.source === source && ref.owner.pack === pack;
      })
    )
      continue;
    const packPath = join(workflowsRoot, pack);
    if (!(await isPackagedDirectory(packPath, onMissing))) continue;
    await discoverPackScripts(packPath, pack, source, scripts, scan);
  }
  return scripts;
}

/**
 * The folders of a pack whose own `scripts/` are read, as the pack layout lists them; none
 * when the pack folder is gone. A folder with no YAML keeps its scripts, as a `_shared`
 * folder always has. A folder the layout refuses by name or YAML count holds no workflow,
 * so nothing names its scripts; one it cannot read fails discovery, so a script there is
 * not reported missing.
 */
async function packScriptFolders(
  packPath: string,
  pack: string,
  { onMissing, packCopy }: ScriptScan
): Promise<string[]> {
  const files = packCopy ? packCopyView(liveFiles, packCopy) : liveFiles;
  const listing = await readPackWorkflowFolders(files, packPath, pack);
  if ('error' in listing) {
    const err = listing.error.cause as NodeJS.ErrnoException | undefined;
    if (err?.code === 'ENOENT') {
      onMissing?.(packPath, err);
      return [];
    }
    throw new Error(`Failed to read packaged workflow pack "${packPath}": ${err?.message}`, {
      cause: err,
    });
  }
  const folders: string[] = [];
  for (const entry of listing.folders) {
    if (entry.kind !== 'error') folders.push(entry.folder);
    else if (entry.error.errorType === 'read_error') {
      const err = entry.error.cause as Error | undefined;
      const path = join(packPath, entry.folder);
      throw new Error(`Failed to inspect packaged workflow "${path}": ${err?.message}`, {
        cause: err,
      });
    }
  }
  return folders;
}

/** The requested script names of one pack, by workflow folder; undefined when all are wanted. */
function requestedPackScripts(
  requestedNames: ReadonlySet<string> | undefined,
  source: WorkflowSource,
  pack: string
): Map<string, Set<string>> | undefined {
  if (requestedNames === undefined) return undefined;
  const byWorkflow = new Map<string, Set<string>>();
  for (const name of requestedNames) {
    const ref = parsePackagedResourceReference(name);
    if (ref?.owner.source !== source || ref.owner.pack !== pack) continue;
    const names = byWorkflow.get(ref.owner.workflow) ?? new Set<string>();
    byWorkflow.set(ref.owner.workflow, names.add(ref.name));
  }
  return byWorkflow;
}

/**
 * Add one pack's scripts to `scripts`, owner-qualified: each workflow's own, and the
 * pack's shared scripts under every workflow that has none of that name.
 */
async function discoverPackScripts(
  packPath: string,
  pack: string,
  source: WorkflowSource,
  scripts: Map<string, ScriptDefinition>,
  scan: ScriptScan
): Promise<void> {
  const workflowFolders = await packScriptFolders(packPath, pack, scan);
  const requested = requestedPackScripts(scan.requestedNames, source, pack);
  if (requested?.size === 0) return;
  const sharedScripts = await scanScripts(join(packPath, PACK_SHARED_SCRIPTS_PATH), {
    ...scan,
    requestedNames: requested && new Set([...requested.values()].flatMap(names => [...names])),
  });
  for (const workflow of workflowFolders) {
    const localNames = requested && (requested.get(workflow) ?? new Set<string>());
    if (localNames?.size === 0) continue;
    const ownScripts = await scanScripts(join(packPath, workflow, 'scripts'), {
      ...scan,
      requestedNames: localNames,
    });
    // Shared first, so the workflow's own script of the same name replaces it.
    const available = [...sharedScripts, ...ownScripts].filter(
      ([name]) => localNames === undefined || localNames.has(name)
    );
    for (const [name, definition] of available) {
      const qualifiedName = formatPackagedResourceReference({ source, pack, workflow }, name);
      scripts.set(qualifiedName, { ...definition, name: qualifiedName });
    }
  }
}

/** Installed packs' scripts, from the same receipts or capture discovery reads. */
async function discoverInstalledPackScripts(
  roots: WorkflowSourceRoots,
  scan: ScriptScan
): Promise<Map<string, ScriptDefinition>> {
  const scripts = new Map<string, ScriptDefinition>();
  const listed = await listInstalledPacks(roots.installed);
  if (roots.installed.kind === 'captured') {
    const failure = listed.errors[0];
    if (failure) throw failure.cause ?? new Error(failure.message);
  }
  for (const pack of listed.packs) {
    await discoverPackScripts(pack.dir, pack.key, 'installed', scripts, scan);
  }
  return scripts;
}

async function ensureBundledScriptTree(unitDir: string, files: [string, string][]): Promise<void> {
  try {
    if (!(await stat(unitDir)).isDirectory()) {
      throw new Error(`Bundled script cache is not a directory: ${unitDir}`);
    }
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // Publish the complete tree at once; another discovery must never see half a pack.
  const staging = `${unitDir}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(staging, { recursive: true });
    for (const [relativePath, content] of files) {
      const target = join(staging, relativePath);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, 'utf-8');
    }
    await publishBundledScriptTree(staging, unitDir);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function publishBundledScriptTree(staging: string, unitDir: string): Promise<void> {
  try {
    await rename(staging, unitDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Windows reports EPERM for an existing directory. Accept a competing
    // publisher only when its complete unit is present; other permission
    // failures must retain the original rename error.
    if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EPERM') throw error;
    const published = await stat(unitDir).then(
      info => info.isDirectory(),
      () => false
    );
    if (!published) throw error;
  }
}

async function materializeBundledScripts(): Promise<Map<string, ScriptDefinition>> {
  const scripts = new Map<string, ScriptDefinition>();
  for (const [pack, bundled] of Object.entries(BUNDLED_SCRIPT_PACKS)) {
    const files = Object.entries(bundled.files).sort(([a], [b]) => a.localeCompare(b));
    const contentHash = createHash('sha256')
      .update(JSON.stringify(files))
      .digest('hex')
      .slice(0, 16);
    const packCache = join(getArchonHome(), 'cache', 'workflow-scripts', pack);
    const unitDir = join(packCache, contentHash);
    await ensureBundledScriptTree(unitDir, files);
    for (const [name, entry] of Object.entries(bundled.scripts)) {
      const packaged = parsePackagedResourceReference(name);
      if (packaged?.owner.source !== 'bundled' || packaged.owner.pack !== pack) {
        throw new Error(`Invalid bundled packaged script key: ${name}`);
      }
      scripts.set(name, {
        name,
        path: normalizeSep(join(unitDir, entry.path)),
        runtime: entry.runtime,
      });
    }
  }
  return scripts;
}

async function discoverBundledPackagedScripts(
  roots: WorkflowSourceRoots,
  scan: ScriptScan
): Promise<Map<string, ScriptDefinition>> {
  // A captured run reads the bundled scripts IT froze — the capture materialized a
  // binary's embedded ones to files, so the filesystem path serves both builds.
  if (roots.kind === 'captured')
    return discoverPackagedScripts(roots.bundledWorkflows, 'bundled', scan);
  if (isBinaryBuild()) return materializeBundledScripts();
  const files = (await collectInstalledBundleSources(roots.bundledWorkflows)) ?? [];
  const scripts = new Map<string, ScriptDefinition>();
  for (const file of files) {
    if (file.kind !== 'pack-file') continue;
    for (const entry of file.entries ?? []) {
      scripts.set(entry.name, {
        name: entry.name,
        path: normalizeSep(file.sourcePath),
        runtime: entry.runtime,
      });
    }
  }
  return scripts;
}

/**
 * Discover scripts across all scopes for a given repo cwd.
 *
 * `sourceRoots` overrides where EVERY scope is read from — a run passes the roots of its
 * frozen capture so a statically included global or bundled script cannot change under it.
 *
 * Shared bare-name scripts use repo-over-home precedence. Packaged scripts
 * are owner-qualified and merge without participating in that override rule.
 * Sources are bundled packages, home shared/package scripts, then repo
 * shared/package scripts.
 *
 * Within a single shared scope, duplicate basenames across extensions still
 * throw (matches `discoverScripts` behavior).
 */
export async function discoverScriptsForCwd(
  cwd: string,
  sourceRoots?: WorkflowSourceRoots,
  requestedNames?: ReadonlySet<string>,
  onMissing?: (path: string, error: unknown) => void
): Promise<Map<string, ScriptDefinition>> {
  // Scripts are executable SOURCE, so they resolve under the roots the workflow was read
  // from, not the workspace it acts on. Omitting `sourceRoots` reads live off `cwd`,
  // which is both the in-place case and the pre-capture behavior.
  const roots = sourceRoots ?? liveSourceRoots(cwd, DEFAULT_WORKFLOW_SOURCE_CONFIG);
  const scan: ScriptScan = { requestedNames, onMissing };
  const sharedNames =
    requestedNames &&
    new Set([...requestedNames].filter(name => !parsePackagedResourceReference(name)));
  const sharedScripts = (dir: string) =>
    sharedNames?.size === 0
      ? Promise.resolve(new Map<string, ScriptDefinition>())
      : discoverScripts(dir, sharedNames, onMissing);
  const bundledPackagedScripts = await discoverBundledPackagedScripts(roots, scan);
  const homeScripts = await sharedScripts(roots.globalScripts);
  const homePackagedScripts = await discoverPackagedScripts(roots.globalWorkflows, 'global', scan);
  const repoScripts = roots.project
    ? await sharedScripts(join(roots.project, '.archon', 'scripts'))
    : new Map<string, ScriptDefinition>();
  const repoPackagedScripts = roots.project
    ? await discoverPackagedScripts(join(roots.project, '.archon', 'workflows'), 'project', scan)
    : new Map<string, ScriptDefinition>();
  // A source that is a pack folder, live or captured, holds a project pack at its root.
  const sourcePack = roots.project ? await loadablePackFolder(roots.project) : null;
  if (sourcePack) {
    await discoverPackScripts(sourcePack.dir, sourcePack.name, 'project', repoPackagedScripts, {
      ...scan,
      packCopy: roots.kind === 'live' ? roots.packCopy : undefined,
    });
  }

  // Internal packaged keys include their scope, so included workflows retain
  // exact ownership. Legacy shared scripts keep repo-over-home precedence.
  const merged = new Map<string, ScriptDefinition>(bundledPackagedScripts);
  for (const [name, def] of homeScripts) merged.set(name, def);
  for (const [name, def] of homePackagedScripts) merged.set(name, def);
  for (const [name, def] of repoScripts) {
    if (merged.has(name)) {
      getLog().debug({ name }, 'script.repo_overrides_home');
    }
    merged.set(name, def);
  }
  for (const [name, def] of repoPackagedScripts) merged.set(name, def);
  for (const [name, def] of await discoverInstalledPackScripts(roots, scan)) merged.set(name, def);
  return merged;
}
