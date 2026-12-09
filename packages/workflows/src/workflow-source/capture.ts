import { copyFile, mkdir, rename, rm, stat, writeFile } from 'fs/promises';
import { dirname, join, relative, sep } from 'path';
import * as archonPaths from '@archon/paths';
import { BUNDLED_VERSION } from '@archon/paths/bundled-build';
import type { WorkflowSourceConfig } from '../schemas/workflow-run';
import { resolveBundledScope, writeBundledScope } from './bundled-scope';
import { listInstalledPacks, type InstalledPluginRecord } from './installed-packs';
import { isSystemError, WorkflowSourceUnavailableError } from './integrity';
import {
  digestEntries,
  foldDigest,
  readManifest,
  writeManifest,
  type WorkflowSourceCapture,
  type WorkflowSourceManifest,
} from './manifest';
import {
  BUNDLED_SCOPE_DIR,
  DEFAULT_WORKFLOW_SOURCE_CONFIG,
  GLOBAL_SCOPE_DIR,
  INSTALLED_SCOPE_DIR,
  PROJECT_SCOPE_DIR,
  liveSourceRoots,
  type InstalledPacksRoot,
} from './roots';
import { copyListing, isDirectory, listTree, projectSourceDirs, type TreeListing } from './tree';
import { loadablePackFolder, sourcePackFiles } from './source-pack';
import { getLog } from './log';
import { packLookupGaps } from '../pack-files';
import { readScopePacks } from '../workflow-discovery/pack-layout';

/**
 * Soft ceiling on a capture, in bytes. Exceeding it is NOT an error — a repo is
 * allowed a large scripts tree, and failing the run over it would be worse than the
 * cost. It logs once so an author who accidentally parks a dataset in
 * `.archon/scripts/` finds out from the run rather than from their disk.
 */
const CAPTURE_WARN_BYTES = 64 * 1024 * 1024;

type CapturedScope = 'project' | 'global' | 'bundled' | 'installed';

/** One MUTABLE directory worth copying: its capture-relative destination and its origin. */
interface CaptureJob {
  dest: string;
  from: string;
  scope: Exclude<CapturedScope, 'bundled'>;
  /** The files to copy, when not the whole tree under `from`. */
  listing?: TreeListing;
}

/** The installed packs a capture copies, and what its manifest records about them. */
interface InstalledCapture {
  jobs: CaptureJob[];
  records: InstalledPluginRecord[];
  unavailableWorkflows: string[];
  /** Pack files a parent capture already left out of the packs a child copies from it. */
  unavailablePackFiles: UnavailablePackFile[];
}

type UnavailablePackFile = NonNullable<WorkflowSourceManifest['unavailable_pack_files']>[number];

/**
 * Freeze `sourceRoot`'s executable source, plus every other statically reachable scope,
 * into `captureRoot`.
 *
 * Throws on failure. A capture is the run's only executable source, so a caller that
 * cannot take one must fail the run rather than proceed against live files.
 *
 * The capture is built in a sibling `.partial` directory and renamed into place, so a
 * failure part-way through can never leave a half-populated capture that later reads
 * would treat as authoritative.
 */
export async function captureWorkflowSource(opts: {
  sourceRoot: string;
  captureRoot: string;
  commandFolder?: string;
  sourceConfig?: WorkflowSourceConfig;
  /**
   * Where installed packs are copied from. Omitted, the live installs. A `workflow:`
   * child passes its parent's capture, so a pack updated or removed after the parent
   * started cannot give the child a different revision from its parent.
   */
  installedFrom?: InstalledPacksRoot;
  /** The directory recorded as the authoring origin, when `sourceRoot` is a temporary composition. */
  origin?: string;
  /**
   * Also freeze `sourceRoot/.archon/config.yaml`, under `project/.archon/config.yaml`, so
   * the run reads the project config it started with and the digest covers it.
   */
  includeProjectConfig?: boolean;
  /** One workflow file laid over the source before the digest: a writer judging a save. */
  file?: CaptureFile;
}): Promise<WorkflowSourceCapture & { file?: string }> {
  const {
    sourceRoot,
    captureRoot,
    commandFolder,
    sourceConfig = DEFAULT_WORKFLOW_SOURCE_CONFIG,
  } = opts;
  const origin = opts.origin ?? sourceRoot;

  // The bundled scope is not among the jobs: it is this build's own, read once into a
  // {@link BundledScope} and written from there.
  const installedFrom = opts.installedFrom ?? liveSourceRoots(sourceRoot).installed;
  // Decided before any job lists a file, so no walk reads what the pack lookup refuses.
  const gaps = await packGaps(sourceRoot, installedFrom);
  const jobs = await mutableScopeJobs(sourceRoot, commandFolder, new Set(gaps.keys()));
  const installed = await installedCapture(installedFrom);
  jobs.push(...installed.jobs);

  const fileDest = opts.file && capturedFilePath(sourceRoot, opts.file);
  const staging = `${captureRoot}.partial`;
  await rm(staging, { recursive: true, force: true });
  try {
    const manifest = await stageCapture(staging, jobs, installed, gaps, {
      origin,
      sourceConfig,
      projectConfig: opts.includeProjectConfig ? join(sourceRoot, PROJECT_CONFIG_FILE) : undefined,
      file: opts.file && fileDest !== undefined ? { ...opts.file, dest: fileDest } : undefined,
    });

    // Replace rather than merge: a stale capture at this path would silently mix two
    // vintages of source, which is the failure this module exists to prevent.
    await rm(captureRoot, { recursive: true, force: true });
    await mkdir(dirname(captureRoot), { recursive: true });
    await rename(staging, captureRoot);

    logCaptured(sourceRoot, captureRoot, manifest);
    return {
      origin,
      manifest,
      anchor: { root: captureRoot, digest: manifest.digest, config: manifest.source_config },
      ...(fileDest !== undefined ? { file: join(captureRoot, fileDest) } : {}),
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {
      /* best-effort: the partial directory is inert, and the original error matters more */
    });
    throw error;
  }
}

/**
 * A workflow file a writer proposes: `content` at `path` in the `scope` it would be saved
 * to. The scope is the caller's, never guessed from the path: with no registered project
 * the project root can be the Archon home, which also holds the home workflows folder.
 */
export interface CaptureFile {
  scope: 'project' | 'global';
  path: string;
  content: string;
}

/** Where `file` sits in a capture, relative to its root. */
function capturedFilePath(sourceRoot: string, file: CaptureFile): string {
  const [root, dest] =
    file.scope === 'project'
      ? [sourceRoot, PROJECT_SCOPE_DIR]
      : [archonPaths.getHomeWorkflowsPath(), join(GLOBAL_SCOPE_DIR, 'workflows')];
  if (!archonPaths.isPathInside(root, file.path)) {
    throw new Error(`A ${file.scope} workflow file must be inside '${root}': ${file.path}`);
  }
  return join(dest, relative(root, file.path));
}

/** The project config, relative to a project root. */
const PROJECT_CONFIG_FILE = join('.archon', 'config.yaml');

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (isSystemError(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
    throw error;
  }
}

/**
 * The project and global source directories that exist. A source that is a pack folder
 * also freezes the pack's files at the capture's project root, manifest included, so the
 * captured roots read it through `sourcePackFolder` exactly as the live source was read.
 */
async function mutableScopeJobs(
  sourceRoot: string,
  commandFolder: string | undefined,
  skip: ReadonlySet<string>
): Promise<CaptureJob[]> {
  const jobs: CaptureJob[] = [];
  for (const dir of projectSourceDirs(commandFolder)) {
    const from = join(sourceRoot, dir);
    if (await isDirectory(from))
      jobs.push({ dest: join(PROJECT_SCOPE_DIR, dir), from, scope: 'project' });
  }
  const packFiles = await sourcePackFiles(sourceRoot, skip);
  if (packFiles !== null) {
    jobs.push({ dest: PROJECT_SCOPE_DIR, from: sourceRoot, scope: 'project', listing: packFiles });
  }
  for (const [name, from] of [
    ['workflows', archonPaths.getHomeWorkflowsPath()],
    ['commands', archonPaths.getHomeCommandsPath()],
    ['scripts', archonPaths.getHomeScriptsPath()],
  ] as const) {
    if (await isDirectory(from))
      jobs.push({ dest: join(GLOBAL_SCOPE_DIR, name), from, scope: 'global' });
  }
  return jobs;
}

async function installedCapture(installedFrom: InstalledPacksRoot): Promise<InstalledCapture> {
  const { packs, errors } = await listInstalledPacks(installedFrom);
  const jobs: CaptureJob[] = packs.map(pack => ({
    dest: join(INSTALLED_SCOPE_DIR, pack.key),
    from: pack.dir,
    scope: 'installed',
  }));
  if (installedFrom.kind === 'receipts') {
    return {
      jobs,
      records: packs.flatMap(pack => (pack.record ? [pack.record] : [])),
      unavailableWorkflows: errors.flatMap(error =>
        error.workflowName ? [error.workflowName] : []
      ),
      unavailablePackFiles: [],
    };
  }

  // A child copies its parent's frozen packs; one it cannot read is this host's fault.
  if (errors.length > 0) throw errors[0].cause ?? new Error(errors[0].message);
  const parent = await readManifest(installedFrom.captureRoot);
  const keys = new Set(packs.map(pack => pack.key));
  const records = parent.version === 2 ? parent.installed_plugins : [];
  for (const record of records) {
    if (!keys.has(record.key)) {
      throw new WorkflowSourceUnavailableError(
        join(installedFrom.captureRoot, INSTALLED_SCOPE_DIR, record.key),
        new Error('Installed pack recorded by the parent capture could not be listed')
      );
    }
  }
  return {
    jobs,
    records,
    unavailableWorkflows: parent.unavailable_installed_workflows ?? [],
    unavailablePackFiles: (parent.unavailable_pack_files ?? []).filter(file =>
      file.path.startsWith(`${INSTALLED_SCOPE_DIR}/`)
    ),
  };
}

/**
 * The pack lookup files the copy must leave out, by absolute path, with the reason
 * (`packLookupGaps`), for every pack a capture freezes from live folders: the project's,
 * the source pack folder, the home scope's and each installed pack. Whichever job's folder
 * holds a pack, its walk skips these, so a capture never holds bytes from outside a pack,
 * never drops a broken own command so the captured pack falls back to the shared one, and
 * never stops on one unreadable file.
 */
async function packGaps(
  sourceRoot: string,
  installedFrom: InstalledPacksRoot
): Promise<Map<string, string>> {
  const [workflowFolder] = archonPaths.getWorkflowFolderSearchPaths();
  const roots = [
    ...(await readScopePacks(join(sourceRoot, workflowFolder ?? ''))).packs.map(p => p.path),
    ...(await readScopePacks(archonPaths.getHomeWorkflowsPath())).packs.map(p => p.path),
  ];
  const sourcePack = await loadablePackFolder(sourceRoot);
  if (sourcePack !== null) roots.push(sourcePack.dir);
  // A child copying its parent's packs inherits the parent's record instead.
  if (installedFrom.kind === 'receipts') {
    roots.push(...(await listInstalledPacks(installedFrom)).packs.map(pack => pack.dir));
  }
  const gaps = new Map<string, string>();
  for (const root of roots) {
    for (const [packPath, error] of await packLookupGaps(root)) {
      gaps.set(join(root, ...packPath.split('/')), error);
    }
  }
  return gaps;
}

/** Populate `staging` and write its manifest. */
async function stageCapture(
  staging: string,
  jobs: readonly CaptureJob[],
  installed: InstalledCapture,
  gaps: ReadonlyMap<string, string>,
  source: {
    origin: string;
    sourceConfig: WorkflowSourceConfig;
    projectConfig?: string;
    file?: CaptureFile & { dest: string };
  }
): Promise<WorkflowSourceManifest> {
  let fileCount = 0;
  let byteCount = 0;
  const scopesCaptured = new Set<CapturedScope>(jobs.map(j => j.scope));
  const unavailablePackFiles = [...installed.unavailablePackFiles];
  const skip = new Set(gaps.keys());
  for (const [path, error] of gaps) {
    // Recorded under the job whose folder holds it most closely: the one that copies it.
    const job = jobs
      .filter(candidate => archonPaths.isPathInside(candidate.from, path))
      .sort((a, b) => b.from.length - a.from.length)[0];
    if (job === undefined) continue;
    unavailablePackFiles.push({
      path: join(job.dest, relative(job.from, path)).split(sep).join('/'),
      error,
    });
  }
  await mkdir(staging, { recursive: true });
  for (const job of jobs) {
    const target = join(staging, job.dest);
    await mkdir(dirname(target), { recursive: true });
    const listing = job.listing ?? (await listTree(job.from, skip));
    const copied = await copyListing(listing, target);
    fileCount += copied.files;
    byteCount += copied.bytes;
  }
  if (source.projectConfig !== undefined && (await isFile(source.projectConfig))) {
    const target = join(staging, PROJECT_SCOPE_DIR, PROJECT_CONFIG_FILE);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source.projectConfig, target);
    fileCount += 1;
    byteCount += (await stat(target)).size;
    scopesCaptured.add('project');
  }
  if (source.file !== undefined) {
    const target = join(staging, source.file.dest);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, source.file.content);
    scopesCaptured.add(source.file.scope);
  }

  // The run's own bundled bytes, written from what this process already holds. They have
  // to be present, not referenced: that is what lets a run that statically included a
  // bundled workflow prove on resume that it did not change under an Archon upgrade.
  const bundled = await resolveBundledScope();
  if (bundled) {
    await writeBundledScope(bundled, staging);
    fileCount += bundled.files.length;
    byteCount += bundled.byteCount;
    scopesCaptured.add('bundled');
  }

  // The bundled files were written from bytes whose hashes are already known, so reading
  // them back would restate what the scope already carries. Everything else is read.
  const entries = await digestEntries(staging, bundled ? BUNDLED_SCOPE_DIR : undefined);
  const fields = {
    engine_version: BUNDLED_VERSION,
    origin: source.origin,
    captured_at: new Date().toISOString(),
    digest: foldDigest([...entries, ...(bundled?.files ?? [])]),
    file_count: fileCount,
    byte_count: byteCount,
    scopes: [...scopesCaptured],
    source_config: source.sourceConfig,
    ...(installed.unavailableWorkflows.length > 0
      ? { unavailable_installed_workflows: installed.unavailableWorkflows }
      : {}),
    ...(unavailablePackFiles.length > 0
      ? {
          unavailable_pack_files: unavailablePackFiles.sort((a, b) =>
            a.path < b.path ? -1 : a.path > b.path ? 1 : 0
          ),
        }
      : {}),
  };
  const manifest: WorkflowSourceManifest =
    installed.records.length > 0
      ? { version: 2, ...fields, installed_plugins: installed.records }
      : { version: 1, ...fields };
  await writeManifest(staging, manifest);
  return manifest;
}

function logCaptured(
  sourceRoot: string,
  captureRoot: string,
  manifest: WorkflowSourceManifest
): void {
  const { file_count: fileCount, byte_count: byteCount } = manifest;
  if (byteCount > CAPTURE_WARN_BYTES) {
    getLog().warn(
      { sourceRoot, captureRoot, fileCount, byteCount, limitBytes: CAPTURE_WARN_BYTES },
      'workflow.source_capture_large'
    );
  }
  getLog().debug(
    { sourceRoot, captureRoot, fileCount, byteCount, scopes: manifest.scopes },
    'workflow.source_captured'
  );
}
