/**
 * The files a run leaves on disk, and their removal once its row is gone or its files are
 * retired.
 *
 * A run writes three paths under its project's storage root, all keyed by its id: its
 * artifacts directory, its JSONL log and its frozen workflow source. The store deletes
 * rows and records retired files; this removes those paths for the runs it returned
 * (`removeRunFiles`), and finds the ones whose row was deleted before anything removed them
 * (`findOrphanRunFiles`).
 *
 * A current run's frozen source path is a link into the project's shared source store, and
 * that link is the run's only reference to its store entry. Removing run paths therefore
 * ends with a sweep of the store: an entry no run's link names is withdrawn under the
 * store's lock (see `withdrawUnreferencedEntries`) and removed.
 */
import type { Dirent } from 'node:fs';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import {
  RUN_ID_PATTERN,
  getArchonWorkspacesPath,
  getRunArtifactsDirForRoot,
  getRunLogPathForRoot,
  getRunWorkflowSourceDirForRoot,
  getStoragePathsForRoot,
  getWorkflowSourceStoreDirForRoot,
  resolveRunStorageRoot,
} from '@archon/paths/archon-paths';
import { pathBytes } from '@archon/paths/path-bytes';
import { STAGED_SOURCE_TTL_MS } from '@archon/workflows/staged-source-ttl';
import {
  unreferencedEntries,
  withdrawUnreferencedEntries,
} from '@archon/workflows/workflow-source';
import type { DeletedWorkflowRun, IWorkflowStore } from '@archon/workflows/store';

import type { RunFilesReport } from '../../schemas/run-files';

export type { RunFilesReport };

/** Removes one path and everything under it; injected by tests to fail a removal. */
export type RemovePath = (path: string) => Promise<void>;

const removeTree: RemovePath = path => rm(path, { recursive: true, force: true });

/** Which of a run's paths a path is: its artifacts, its log, or its frozen workflow source. */
export type RunFileKind = 'artifacts' | 'logs' | 'source';

/** One of a run's paths, with which of them it is. */
export interface RunPath {
  kind: RunFileKind;
  path: string;
}

/** The paths the engine writes for a run under its project root. */
function runPaths(root: string, runId: string): RunPath[] {
  return [
    { kind: 'artifacts', path: getRunArtifactsDirForRoot(root, runId) },
    { kind: 'logs', path: getRunLogPathForRoot(root, runId) },
    { kind: 'source', path: getRunWorkflowSourceDirForRoot(root, runId) },
  ];
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? `${error.code}: ` : '';
    return `${code}${error.message}`;
  }
  return String(error);
}

/**
 * Where a run directory (`logs/`, `artifacts/runs/`, `workflow-source/runs/`) really is.
 * It is `contained` only when it sits on disk where its name says, under the real
 * workspaces root: an operator may link a storage directory elsewhere, and a link between
 * the workspaces root and the directory would take removal outside the workspace.
 * `resolveRunStorageRoot` checks names only, so this is the check that reads the disk.
 */
export async function containment(
  dir: string
): Promise<'contained' | 'missing' | { linksTo: string }> {
  const workspaces = getArchonWorkspacesPath();
  const rel = relative(workspaces, dir);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return { linksTo: dir };
  let real: string;
  try {
    real = await realpath(dir);
  } catch (error) {
    if (isNotFound(error)) return 'missing';
    throw error;
  }
  return real === join(await realpath(workspaces), rel) ? 'contained' : { linksTo: real };
}

function emptyReport(): RunFilesReport {
  return {
    removedBytes: 0,
    removedSourceEntries: 0,
    failed: [],
    unlocated: [],
  };
}

/**
 * The run's paths whose directory links outside the workspace: removal refuses each of
 * them, so a caller that must remove all three or none checks first.
 */
export async function runPathsOutsideWorkspace(
  paths: readonly string[]
): Promise<{ path: string; linksTo: string }[]> {
  const outside: { path: string; linksTo: string }[] = [];
  for (const path of paths) {
    const where = await containment(dirname(path));
    if (typeof where === 'object') outside.push({ path, linksTo: where.linksTo });
  }
  return outside;
}

/** Remove each path, adding to `report`; a failure is recorded and the rest continue. */
async function removePaths(
  paths: readonly string[],
  report: RunFilesReport,
  remove: RemovePath
): Promise<void> {
  for (const path of paths) {
    try {
      const where = await containment(dirname(path));
      if (where === 'missing') continue;
      if (where !== 'contained') {
        report.failed.push({
          path,
          error: `not removed: its directory is ${where.linksTo}, outside the project workspace`,
        });
        continue;
      }
      const bytes = await pathBytes(path);
      await remove(path);
      report.removedBytes += bytes;
    } catch (error) {
      if (!isNotFound(error)) report.failed.push({ path, error: describe(error) });
    }
  }
}

/** Where a run's files are: its project root and its three paths. */
export type RunFilesLocation =
  | { kind: 'located'; root: string; paths: RunPath[] }
  /** No trusted root, or an id that is not a run id. */
  | { kind: 'unlocated' }
  /** The project lookup failed, so no path can be built. */
  | { kind: 'failed'; error: string };

export async function locateRunFiles(
  run: DeletedWorkflowRun,
  store: Pick<IWorkflowStore, 'getCodebase'>
): Promise<RunFilesLocation> {
  // The id becomes a path segment, so only a run id's shape may build one.
  if (!RUN_ID_PATTERN.test(run.id)) return { kind: 'unlocated' };
  let root = resolveRunStorageRoot(run, null);
  if (!root && run.codebase_id) {
    try {
      root = resolveRunStorageRoot(run, await store.getCodebase(run.codebase_id));
    } catch (error) {
      return { kind: 'failed', error: `project lookup failed: ${describe(error)}` };
    }
  }
  return root ? { kind: 'located', root, paths: runPaths(root, run.id) } : { kind: 'unlocated' };
}

/**
 * Remove one located run's paths, without sweeping its project's source store: a caller
 * removing many runs sweeps each project once afterwards ({@link sweepSourceStores}).
 */
export async function removeRunPaths(
  paths: readonly string[],
  remove: RemovePath = removeTree
): Promise<RunFilesReport> {
  const report = emptyReport();
  await removePaths(paths, report, remove);
  return report;
}

/**
 * Sweep each project's shared source store after run paths were removed: an entry no run
 * links to any more is withdrawn and removed. Never call this to measure: withdrawal moves
 * entries even when `remove` does nothing ({@link sourceEntriesFreedBy} measures).
 */
export async function sweepSourceStores(
  roots: Iterable<string>,
  remove: RemovePath = removeTree
): Promise<RunFilesReport> {
  const report = emptyReport();
  for (const root of new Set(roots)) await sweepSourceStore(root, report, remove);
  return report;
}

/**
 * Remove the files of runs whose rows are already deleted. Never throws for a file: a
 * failed removal is in the report with its path, and the row deletion stands.
 */
export async function removeRunFiles(
  runs: readonly DeletedWorkflowRun[],
  store: Pick<IWorkflowStore, 'getCodebase'>,
  remove: RemovePath = removeTree
): Promise<RunFilesReport> {
  const report = emptyReport();
  const roots = new Set<string>();
  for (const run of runs) {
    const location = await locateRunFiles(run, store);
    // No path can be built without the project, so the run id stands in for one.
    if (location.kind === 'failed') report.failed.push({ path: run.id, error: location.error });
    else if (location.kind === 'unlocated') report.unlocated.push(run.id);
    else {
      await removePaths(
        location.paths.map(({ path }) => path),
        report,
        remove
      );
      roots.add(location.root);
    }
  }
  for (const root of roots) await sweepSourceStore(root, report, remove);
  return report;
}

export interface OrphanRunFile {
  path: string;
  bytes: number;
  /** The project root the path belongs to. */
  project: string;
  /** A run's own path, or a shared source store entry no kept run links to. */
  kind: 'run' | 'source-entry';
  /** Which kind of run file it is; a source store entry is `source`. */
  file: RunFileKind;
}

/** A path with no row too recent to list as an orphan ({@link ORPHAN_MIN_AGE_MS}). */
export type DeferredRunFile = Omit<OrphanRunFile, 'kind'>;

export interface OrphanRunFiles {
  orphans: OrphanRunFile[];
  /** Run directories left unscanned because they link outside the workspace. */
  linked: { path: string; linksTo: string }[];
  /**
   * Paths with no row that changed within {@link ORPHAN_MIN_AGE_MS}, left for now, and when
   * the last of them is old enough to list. A removal that failed part way changes its path,
   * so its leftovers land here first.
   */
  deferred: { paths: DeferredRunFile[]; readyAt: Date | null };
}

/**
 * Younger than this, a run-id path may belong to a run whose row does not exist yet: a
 * container run's frozen source moves to `workflow-source/runs/<id>` before its row is
 * written. The same margin the engine gives an unadopted source capture.
 */
export const ORPHAN_MIN_AGE_MS = STAGED_SOURCE_TTL_MS;

async function directories(path: string): Promise<Dirent[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter(entry => entry.isDirectory());
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

async function children(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

/**
 * Run-id paths under every project's run directories whose id has no row in `store`, and
 * source store entries that no run's link would name once those paths are removed.
 * Projects sit two levels under the workspaces root (`owner/repo`, `_folder/<slug>`,
 * `@cwd/<name>`); symlinked entries are never followed (a run's source link is listed, and
 * removing it unlinks it), and a run directory that links outside the workspace is
 * reported in `linked`, not scanned. A run path that changed within
 * {@link ORPHAN_MIN_AGE_MS} is counted in `deferred`, not listed.
 */
export async function findOrphanRunFiles(
  store: Pick<IWorkflowStore, 'getWorkflowRun'>,
  now: number = Date.now()
): Promise<OrphanRunFiles> {
  const result: OrphanRunFiles = {
    orphans: [],
    linked: [],
    deferred: { paths: [], readyAt: null },
  };
  const known = new Map<string, boolean>();
  const hasRow = async (id: string): Promise<boolean> => {
    let value = known.get(id);
    if (value === undefined) {
      value = (await store.getWorkflowRun(id)) !== null;
      known.set(id, value);
    }
    return value;
  };
  for (const project of await projectRoots()) {
    for (const directory of runDirectories(project)) {
      const where = await containment(directory.parent);
      if (where === 'missing') continue;
      if (where === 'contained') await scanRunDirectory(project, directory, hasRow, now, result);
      else result.linked.push({ path: directory.parent, linksTo: where.linksTo });
    }
    await scanSourceStore(project, result);
  }
  return result;
}

/** The run id a run directory's entry is named for, or null when it is not a run's. */
type RunIdOf = (name: string) => string | null;

/** Every project root, two levels under the workspaces root. */
export async function projectRoots(): Promise<string[]> {
  const workspaces = getArchonWorkspacesPath();
  const found: string[] = [];
  for (const owner of await directories(workspaces)) {
    for (const project of await directories(join(workspaces, owner.name)))
      found.push(join(workspaces, owner.name, project.name));
  }
  return found;
}

/** One of a project's run directories, holding one kind of run file. */
interface RunDirectory {
  parent: string;
  kind: RunFileKind;
  idOf: RunIdOf;
  links: boolean;
}

/**
 * A project's three run directories. Only `workflow-source/runs` holds links of the
 * engine's own: a run's link into the source store.
 */
function runDirectories(project: string): RunDirectory[] {
  const storage = getStoragePathsForRoot(project);
  const named: RunIdOf = name => name;
  const log: RunIdOf = name => (name.endsWith('.jsonl') ? name.slice(0, -6) : null);
  return [
    { parent: join(storage.artifactsRoot, 'runs'), kind: 'artifacts', idOf: named, links: false },
    { parent: sourceRunsDir(project), kind: 'source', idOf: named, links: true },
    { parent: storage.logsDir, kind: 'logs', idOf: log, links: false },
  ];
}

function sourceRunsDir(project: string): string {
  return join(getStoragePathsForRoot(project).workflowSourceRoot, 'runs');
}

/** Add one run directory's entries with no row to `result`, as orphans or deferred. */
async function scanRunDirectory(
  project: string,
  { parent, kind, idOf, links }: RunDirectory,
  hasRow: (id: string) => Promise<boolean>,
  now: number,
  result: OrphanRunFiles
): Promise<void> {
  for (const entry of await children(parent)) {
    const id = entry.isSymbolicLink() && !links ? null : idOf(entry.name);
    if (id === null || !RUN_ID_PATTERN.test(id) || (await hasRow(id))) continue;
    const path = join(parent, entry.name);
    const changed = (await lstat(path)).mtimeMs;
    const found = { path, project, file: kind, bytes: await pathBytes(path) };
    if (now - changed >= ORPHAN_MIN_AGE_MS) {
      result.orphans.push({ ...found, kind: 'run' });
      continue;
    }
    const ready = changed + ORPHAN_MIN_AGE_MS;
    result.deferred.paths.push(found);
    if (result.deferred.readyAt === null || ready > result.deferred.readyAt.getTime())
      result.deferred.readyAt = new Date(ready);
  }
}

/**
 * Add the project's store entries that no run would link to once the orphans listed so far
 * are removed. Removal re-checks this ({@link sweepSourceStore}): a run may link an entry
 * between the listing and the removal.
 */
async function scanSourceStore(project: string, result: OrphanRunFiles): Promise<void> {
  const leaving = new Set(
    result.orphans.filter(orphan => orphan.project === project).map(orphan => orphan.path)
  );
  const freed = await sourceEntriesFreedBy(project, leaving);
  if (freed === 'missing') return;
  if ('linksTo' in freed) {
    result.linked.push({ path: getWorkflowSourceStoreDirForRoot(project), linksTo: freed.linksTo });
    return;
  }
  for (const entry of freed.entries)
    result.orphans.push({ ...entry, project, kind: 'source-entry', file: 'source' });
}

/**
 * The project's store entries no run would link to once the run paths in `leaving` are
 * gone, with their sizes: what a sweep after removing them would free. Reads only. A store
 * that is missing frees nothing; one linked outside the workspace is never swept.
 */
export async function sourceEntriesFreedBy(
  project: string,
  leaving: ReadonlySet<string>
): Promise<'missing' | { linksTo: string } | { entries: { path: string; bytes: number }[] }> {
  const storeDir = getWorkflowSourceStoreDirForRoot(project);
  const where = await containment(storeDir);
  if (where === 'missing') return 'missing';
  if (where !== 'contained') return { linksTo: where.linksTo };
  const paths = await unreferencedEntries({
    storeDir,
    runsDir: sourceRunsDir(project),
    ignoring: leaving,
  });
  const entries: { path: string; bytes: number }[] = [];
  for (const path of paths) entries.push({ path, bytes: await pathBytes(path) });
  return { entries };
}

/**
 * Remove the project's store entries that no run links to, counting them. A store or runs
 * directory that cannot be read removes nothing: an unread link may name any entry.
 */
async function sweepSourceStore(
  project: string,
  report: RunFilesReport,
  remove: RemovePath
): Promise<void> {
  const storeDir = getWorkflowSourceStoreDirForRoot(project);
  let withdrawn: string[];
  try {
    const where = await containment(storeDir);
    if (where === 'missing') return;
    if (where !== 'contained') {
      report.failed.push({
        path: storeDir,
        error: `not swept: it is ${where.linksTo}, outside the project workspace`,
      });
      return;
    }
    withdrawn = await withdrawUnreferencedEntries({ storeDir, runsDir: sourceRunsDir(project) });
  } catch (error) {
    report.failed.push({ path: storeDir, error: `not swept: ${describe(error)}` });
    return;
  }
  for (const path of withdrawn) {
    try {
      const bytes = await pathBytes(path);
      await remove(path);
      report.removedBytes += bytes;
      report.removedSourceEntries++;
    } catch (error) {
      if (!isNotFound(error)) report.failed.push({ path, error: describe(error) });
    }
  }
}

/**
 * Remove paths {@link findOrphanRunFiles} listed, reported like {@link removeRunFiles}. Store
 * entries are removed by sweeping their projects after the run paths go, so an entry a run
 * linked since the listing stays, and one the removed links freed goes in the same pass.
 */
export async function removeOrphanRunFiles(
  orphans: readonly OrphanRunFile[],
  remove: RemovePath = removeTree
): Promise<RunFilesReport> {
  const report = emptyReport();
  await removePaths(
    orphans.filter(orphan => orphan.kind === 'run').map(orphan => orphan.path),
    report,
    remove
  );
  const projects = new Set(orphans.map(orphan => orphan.project));
  for (const project of projects) await sweepSourceStore(project, report, remove);
  return report;
}
