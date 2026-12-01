/**
 * The files a run leaves on disk, and their removal once its row is gone.
 *
 * A run writes three paths under its project's storage root, all keyed by its id: its
 * artifacts directory, its JSONL log and its frozen workflow source. The store deletes
 * rows; this removes those paths for the rows it deleted (`removeRunFiles`), and finds the
 * ones whose row was deleted before anything removed them (`findOrphanRunFiles`).
 *
 * A current run's frozen source path is a link into the project's shared source store, and
 * that link is the run's only reference to its store entry. Removing run paths therefore
 * ends with a sweep of the store: an entry no run's link names is removed once it is old
 * enough that no run can be about to link it.
 */
import type { Dirent } from 'node:fs';
import { lstat, readdir, readlink, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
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
import { STAGED_SOURCE_TTL_MS } from '@archon/workflows/staged-source-ttl';
import type { DeletedWorkflowRun, IWorkflowStore } from '@archon/workflows/store';

import type { RunFilesReport } from '../../schemas/run-files';

export type { RunFilesReport };

/** Removes one path and everything under it; injected by tests to fail a removal. */
export type RemovePath = (path: string) => Promise<void>;

const removeTree: RemovePath = path => rm(path, { recursive: true, force: true });

/** The paths the engine writes for a run under its project root. */
function runPaths(root: string, runId: string): string[] {
  return [
    getRunArtifactsDirForRoot(root, runId),
    getRunLogPathForRoot(root, runId),
    getRunWorkflowSourceDirForRoot(root, runId),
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

/** Bytes under `path`, without following symlinks. A missing path is 0. */
async function pathBytes(path: string): Promise<number> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (isNotFound(error)) return 0;
    throw error;
  }
  if (!info.isDirectory()) return info.size;
  let total = info.size;
  for (const entry of await readdir(path)) total += await pathBytes(join(path, entry));
  return total;
}

/**
 * Where a run directory (`logs/`, `artifacts/runs/`, `workflow-source/runs/`) really is.
 * It is `contained` only when it sits on disk where its name says, under the real
 * workspaces root: an operator may link a storage directory elsewhere, and a link between
 * the workspaces root and the directory would take removal outside the workspace.
 * `resolveRunStorageRoot` checks names only, so this is the check that reads the disk.
 */
async function containment(dir: string): Promise<'contained' | 'missing' | { linksTo: string }> {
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
    deferredSourceEntries: 0,
    failed: [],
    unlocated: [],
  };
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
    // The id becomes a path segment, so only a run id's shape may build one.
    if (!RUN_ID_PATTERN.test(run.id)) {
      report.unlocated.push(run.id);
      continue;
    }
    let root = resolveRunStorageRoot(run, null);
    if (!root && run.codebase_id) {
      try {
        root = resolveRunStorageRoot(run, await store.getCodebase(run.codebase_id));
      } catch (error) {
        // No path can be built without the project, so the run id stands in for one.
        report.failed.push({ path: run.id, error: `project lookup failed: ${describe(error)}` });
        continue;
      }
    }
    if (!root) {
      report.unlocated.push(run.id);
      continue;
    }
    await removePaths(runPaths(root, run.id), report, remove);
    roots.add(root);
  }
  for (const root of roots) await sweepSourceStore(root, report, remove, Date.now());
  return report;
}

export interface OrphanRunFile {
  path: string;
  bytes: number;
  /** The project root the path belongs to. */
  project: string;
  /** A run's own path, or a shared source store entry no kept run links to. */
  kind: 'run' | 'source-entry';
}

export interface OrphanRunFiles {
  orphans: OrphanRunFile[];
  /** Run directories left unscanned because they link outside the workspace. */
  linked: { path: string; linksTo: string }[];
  /**
   * Paths with no row that changed within {@link ORPHAN_MIN_AGE_MS}, left for now, and when
   * the last of them is old enough to list. A removal that failed part way changes its path,
   * so its leftovers land here first.
   */
  deferred: { count: number; readyAt: Date | null };
}

/**
 * Younger than this, a run-id path may belong to a run whose row does not exist yet: a
 * container run's frozen source moves to `workflow-source/runs/<id>` before its row is
 * written. The same margin the engine gives an unadopted source capture. A source store
 * entry no link names is kept for the same margin, because a run that reuses an entry
 * refreshes its age before it creates its link.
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
 * reported in `linked`, not scanned. A path that changed within {@link ORPHAN_MIN_AGE_MS}
 * is counted in `deferred`, not listed.
 */
export async function findOrphanRunFiles(
  store: Pick<IWorkflowStore, 'getWorkflowRun'>,
  now: number = Date.now()
): Promise<OrphanRunFiles> {
  const result: OrphanRunFiles = { orphans: [], linked: [], deferred: { count: 0, readyAt: null } };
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
    for (const { parent, idOf, links } of runDirectories(project)) {
      const where = await containment(parent);
      if (where === 'missing') continue;
      if (where === 'contained')
        await scanRunDirectory(project, parent, idOf, links, hasRow, now, result);
      else result.linked.push({ path: parent, linksTo: where.linksTo });
    }
    await scanSourceStore(project, now, result);
  }
  return result;
}

/** The run id a run directory's entry is named for, or null when it is not a run's. */
type RunIdOf = (name: string) => string | null;

/** Every project root, two levels under the workspaces root. */
async function projectRoots(): Promise<string[]> {
  const workspaces = getArchonWorkspacesPath();
  const found: string[] = [];
  for (const owner of await directories(workspaces)) {
    for (const project of await directories(join(workspaces, owner.name)))
      found.push(join(workspaces, owner.name, project.name));
  }
  return found;
}

/**
 * A project's three run directories. Only `workflow-source/runs` holds links of the
 * engine's own: a run's link into the source store.
 */
function runDirectories(project: string): { parent: string; idOf: RunIdOf; links: boolean }[] {
  const storage = getStoragePathsForRoot(project);
  const named: RunIdOf = name => name;
  const log: RunIdOf = name => (name.endsWith('.jsonl') ? name.slice(0, -6) : null);
  return [
    { parent: join(storage.artifactsRoot, 'runs'), idOf: named, links: false },
    { parent: sourceRunsDir(project), idOf: named, links: true },
    { parent: storage.logsDir, idOf: log, links: false },
  ];
}

function sourceRunsDir(project: string): string {
  return join(getStoragePathsForRoot(project).workflowSourceRoot, 'runs');
}

/** Add an orphan path, last changed at `changed`, to `result`: listed when old enough, else deferred. */
async function listOrDefer(
  result: OrphanRunFiles,
  orphan: Omit<OrphanRunFile, 'bytes'>,
  changed: number,
  now: number
): Promise<void> {
  if (now - changed >= ORPHAN_MIN_AGE_MS) {
    result.orphans.push({ ...orphan, bytes: await pathBytes(orphan.path) });
    return;
  }
  const ready = changed + ORPHAN_MIN_AGE_MS;
  result.deferred.count++;
  if (result.deferred.readyAt === null || ready > result.deferred.readyAt.getTime())
    result.deferred.readyAt = new Date(ready);
}

/** Add one run directory's entries with no row to `result`, as orphans or deferred. */
async function scanRunDirectory(
  project: string,
  parent: string,
  idOf: RunIdOf,
  links: boolean,
  hasRow: (id: string) => Promise<boolean>,
  now: number,
  result: OrphanRunFiles
): Promise<void> {
  for (const entry of await children(parent)) {
    const id = entry.isSymbolicLink() && !links ? null : idOf(entry.name);
    if (id === null || !RUN_ID_PATTERN.test(id) || (await hasRow(id))) continue;
    const path = join(parent, entry.name);
    await listOrDefer(result, { path, project, kind: 'run' }, (await lstat(path)).mtimeMs, now);
  }
}

/**
 * Add the project's store entries that no run would link to once the orphans listed so far
 * are removed. Removal re-checks this ({@link sweepSourceStore}): a run may link an entry
 * between the listing and the removal.
 */
async function scanSourceStore(
  project: string,
  now: number,
  result: OrphanRunFiles
): Promise<void> {
  const storeDir = getWorkflowSourceStoreDirForRoot(project);
  const where = await containment(storeDir);
  if (where === 'missing') return;
  if (where !== 'contained') {
    result.linked.push({ path: storeDir, linksTo: where.linksTo });
    return;
  }
  const leaving = new Set(
    result.orphans.filter(orphan => orphan.project === project).map(orphan => orphan.path)
  );
  for (const entry of await unreferencedSourceEntries(project, leaving)) {
    await listOrDefer(
      result,
      { path: entry.path, project, kind: 'source-entry' },
      entry.changed,
      now
    );
  }
}

/** A store entry is named by a 64-hex content key; `.replaced-*` is a damaged entry set aside. */
const SOURCE_ENTRY_NAME = /^(?:[0-9a-f]{64}|\.replaced-[0-9a-f]{64}-.+)$/;

/**
 * The project's store entries that no link under `workflow-source/runs` names, ignoring the
 * links in `ignoring`. A link is matched by the last segment of its target, not by its
 * resolved path: the same directory can be spelled more than one way (a Windows junction
 * stores an absolute target), and a spelling that failed to match would delete an entry a
 * run still uses. Matching by name can only keep an entry, never remove a used one.
 */
async function unreferencedSourceEntries(
  project: string,
  ignoring: ReadonlySet<string>
): Promise<{ path: string; changed: number }[]> {
  const storeDir = getWorkflowSourceStoreDirForRoot(project);
  const runsDir = sourceRunsDir(project);
  const referenced = new Set<string>();
  for (const entry of await children(runsDir)) {
    const link = join(runsDir, entry.name);
    if (!entry.isSymbolicLink() || ignoring.has(link)) continue;
    referenced.add(basename((await readlink(link)).replace(/[\\/]+$/, '')));
  }
  const unreferenced: { path: string; changed: number }[] = [];
  for (const entry of await directories(storeDir)) {
    if (!SOURCE_ENTRY_NAME.test(entry.name) || referenced.has(entry.name)) continue;
    const path = join(storeDir, entry.name);
    unreferenced.push({ path, changed: (await lstat(path)).mtimeMs });
  }
  return unreferenced;
}

/**
 * Remove the project's store entries that no run links to and that are old enough that no
 * run can be about to link one; count the younger ones as deferred. A store or runs
 * directory that cannot be read removes nothing: an unread link may name any entry.
 */
async function sweepSourceStore(
  project: string,
  report: RunFilesReport,
  remove: RemovePath,
  now: number
): Promise<void> {
  const storeDir = getWorkflowSourceStoreDirForRoot(project);
  let entries: { path: string }[];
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
    entries = await unreferencedSourceEntries(project, new Set());
  } catch (error) {
    report.failed.push({ path: storeDir, error: `not swept: ${describe(error)}` });
    return;
  }
  for (const entry of entries) {
    try {
      // Read again just before removal: a run reusing the entry refreshes its age first.
      if (now - (await lstat(entry.path)).mtimeMs < ORPHAN_MIN_AGE_MS) {
        report.deferredSourceEntries++;
        continue;
      }
      const bytes = await pathBytes(entry.path);
      await remove(entry.path);
      report.removedBytes += bytes;
      report.removedSourceEntries++;
    } catch (error) {
      if (!isNotFound(error)) report.failed.push({ path: entry.path, error: describe(error) });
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
  for (const project of projects) await sweepSourceStore(project, report, remove, Date.now());
  return report;
}
