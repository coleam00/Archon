/**
 * The files a run leaves on disk, and their removal once its row is gone or its files are
 * retired.
 *
 * A run writes three paths under its project's storage root, all keyed by its id: its
 * artifacts directory, its JSONL log and its frozen workflow source, which for a recorded start
 * has the capture's id after the run's (`getCaptureSourceDir`). The store deletes
 * rows and records retired files; this removes those paths for the runs it returned
 * (`removeRunFiles`), and finds the ones no run and no waiting start owns any more
 * (`findOrphanRunFiles`).
 *
 * A current run's frozen source path is a link into the project's shared source store, and
 * that link is the run's only reference to its store entry. Removing run paths therefore
 * ends with a sweep of the store: an entry no run's link names is withdrawn under the
 * store's lock (see `withdrawUnreferencedEntries`) and removed.
 */
import type { Dirent } from 'node:fs';
import { constants } from 'node:fs';
import { access, lstat, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, relative, sep } from 'node:path';
import {
  RUN_ID_PATTERN,
  getArchonWorkspacesPath,
  isPathInside,
  getRunArtifactsDirForRoot,
  getRunLogPathForRoot,
  getRunWorkflowSourceDirForRoot,
  getStoragePathsForRoot,
  getWorkflowSourceStoreDirForRoot,
  resolveRunStorageRoot,
  runIdOfSourceDirName,
} from '@archon/paths/archon-paths';
import { pathBytes } from '@archon/paths/path-bytes';
import { isMissingPathError } from '@archon/paths/missing-path';
import { removeTree, withFoldersOpen } from '@archon/paths/writable-tree';
import { STAGED_SOURCE_TTL_MS } from '@archon/workflows/staged-source-ttl';
import {
  unreferencedEntries,
  withdrawUnreferencedEntries,
} from '@archon/workflows/workflow-source';
import type { DeletedWorkflowRun, IWorkflowStore } from '@archon/workflows/store';

import type { RunFilesReport } from '../../schemas/run-files';
import { type NamedRunReads, readNamedRun } from '../../workflows/start-state';
import type { LinkedPath, OrphanRunFile, OrphanRunFiles, RunFileKind } from './reports';

export type { RunFilesReport };

/** Removes one path and everything under it; injected by tests to fail a removal. */
export type RemovePath = (path: string) => Promise<void>;

/**
 * A dry run's stand-in for removal: removes nothing, and throws where removing `path` would
 * be refused, so a dry run counts only what a pass can free. Unlinking an entry needs write
 * and search on its directory. Emptying a directory means listing it and unlinking its
 * entries, so a directory with entries needs read, write and search; an empty one goes on
 * its parent's permissions alone. Inside `path` the locked folders are open for the check, as
 * `removeTree` opens them; the directory `path` is in is never opened by either.
 */
export const checkRemovable: RemovePath = async path => {
  const { W_OK, X_OK } = constants;
  await access(dirname(path), W_OK | X_OK);
  const check = async (dir: string): Promise<void> => {
    // Listing it, as removal does, needs read; refused here where removal would be.
    const entries = await readdir(dir, { withFileTypes: true });
    if (entries.length === 0) return;
    await access(dir, W_OK | X_OK);
    for (const entry of entries) if (entry.isDirectory()) await check(join(dir, entry.name));
  };
  if ((await lstat(path)).isDirectory()) await withFoldersOpen(path, () => check(path));
};

/** One of a run's paths, with which of them it is. */
export interface RunPath {
  kind: RunFileKind;
  path: string;
}

/**
 * The paths the engine writes for a run under its project root: its source is every entry of the
 * source runs directory named for it, one for each capture left there.
 */
async function runPaths(root: string, runId: string): Promise<RunPath[]> {
  const named = getRunWorkflowSourceDirForRoot(root, runId);
  const captured = (await children(dirname(named)))
    .filter(({ name }) => name !== runId && runIdOfSourceDirName(name) === runId)
    .map(({ name }) => join(dirname(named), name));
  return [
    { kind: 'artifacts', path: getRunArtifactsDirForRoot(root, runId) },
    { kind: 'logs', path: getRunLogPathForRoot(root, runId) },
    ...[named, ...captured].map(path => ({ kind: 'source' as const, path })),
  ];
}

/** A path that does not exist, or runs through a file where it names a directory. */
function isMissing(error: unknown): boolean {
  return (
    isMissingPathError(error) ||
    (error instanceof Error && 'code' in error && error.code === 'ENOTDIR')
  );
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? `${error.code}: ` : '';
    return `${code}${error.message}`;
  }
  return String(error);
}

/**
 * Where a path in the workspaces root really is: the one answer discovery, the orphan scan,
 * removal, retention and the home report all read.
 *
 * It is `contained` when it sits on disk where its name says, under the real workspaces
 * root. A link at any level puts it elsewhere (`linksTo`): an operator may move a project,
 * an owner directory or a storage directory away and link it back, and following that link
 * would take a scan or a removal out of the workspace. The one link that is contained is
 * the engine's own: a run's frozen-source link in a project's `workflow-source/runs/` that
 * leads into that project's source store. `resolveRunStorageRoot` checks names only, so
 * this is the check that reads the disk.
 */
export async function containment(
  path: string
): Promise<'contained' | 'missing' | { linksTo: string }> {
  const workspaces = getArchonWorkspacesPath();
  const rel = relative(workspaces, path);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return { linksTo: path };
  let realWorkspaces: string;
  try {
    realWorkspaces = await realpath(workspaces);
  } catch (error) {
    if (isMissingPathError(error)) return 'missing';
    throw error;
  }
  const expected = join(realWorkspaces, rel);
  // Every directory above it must be where its name says, up to the workspaces root.
  const parent = dirname(rel) === '.' ? 'contained' : await containment(dirname(path));
  if (parent !== 'contained') {
    if (parent === 'missing') return 'missing';
    return { linksTo: join(parent.linksTo, basename(path)) };
  }
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (isMissingPathError(error)) return 'missing';
    throw error;
  }
  if (!info.isSymbolicLink()) return 'contained';
  const target = await linkTarget(path);
  if (target === expected) return 'contained';
  const project = join(workspaces, ...rel.split(sep).slice(0, 2));
  const store = join(
    realWorkspaces,
    relative(workspaces, getWorkflowSourceStoreDirForRoot(project))
  );
  const engineLink = dirname(path) === sourceRunsDir(project) && isPathInside(store, target);
  return engineLink ? 'contained' : { linksTo: target };
}

export function emptyReport(): RunFilesReport {
  return {
    removedBytes: 0,
    removedSourceEntries: 0,
    failed: [],
    unlocated: [],
  };
}

/**
 * The links that stop an ended run's paths from being removed (`removalCandidate`): removal
 * refuses each such path, so a caller that must remove all of them or none checks first.
 */
export async function runPathsOutsideWorkspace(
  paths: readonly string[]
): Promise<{ path: string; linksTo: string }[]> {
  const outside: { path: string; linksTo: string }[] = [];
  for (const path of paths) {
    const candidate = await removalCandidate(path, { open: true });
    if (typeof candidate === 'object' && 'outside' in candidate) outside.push(...candidate.outside);
  }
  return outside;
}

/** Remove each path, adding to `report`; a failure is recorded and the rest continue. */
async function removePaths(
  paths: readonly string[],
  report: RunFilesReport,
  remove: RemovePath
): Promise<void> {
  for (const path of paths) await removePath(path, report, remove);
}

/**
 * Remove one path when `removalCandidate` allows it, adding its bytes to `report`; true when
 * it went. Every removal goes through here, so nothing that links out of the workspace is
 * removed by any route.
 */
async function removePath(
  path: string,
  report: RunFilesReport,
  remove: RemovePath
): Promise<boolean> {
  try {
    const candidate = await removalCandidate(path, { open: true });
    if (candidate === 'missing') return false;
    if ('outside' in candidate) {
      const links = candidate.outside.map(link => `${link.path} is ${link.linksTo}`).join('; ');
      report.failed.push({ path, error: `not removed: ${links}, outside the project workspace` });
      return false;
    }
    await remove(path);
    report.removedBytes += candidate.bytes;
    return true;
  } catch (error) {
    if (!isMissingPathError(error)) report.failed.push({ path, error: describe(error) });
    return false;
  }
}

/** Where a run's files are: its project root and its paths. */
export type RunFilesLocation =
  | { kind: 'located'; root: string; paths: RunPath[] }
  /** No trusted root, or an id that is not a run id. */
  | { kind: 'unlocated' }
  /** The project lookup or the listing of its source paths failed, so not every path is known. */
  | { kind: 'failed'; error: string };

export async function locateRunFiles(
  run: DeletedWorkflowRun,
  store: Pick<IWorkflowStore, 'getCodebase'>
): Promise<RunFilesLocation> {
  // The id becomes a path segment, so only a run id's shape may build one.
  if (!RUN_ID_PATTERN.test(run.id)) return { kind: 'unlocated' };
  const root = await runStorageRoot(run, store);
  if (root !== null && typeof root === 'object') return root;
  if (!root) return { kind: 'unlocated' };
  try {
    return { kind: 'located', root, paths: await runPaths(root, run.id) };
  } catch (error) {
    return { kind: 'failed', error: `its source paths could not be listed: ${describe(error)}` };
  }
}

/**
 * The project storage root a run's files are under: its trusted recorded root, or its
 * project's. Null when there is neither.
 */
export async function runStorageRoot(
  run: Pick<DeletedWorkflowRun, 'output_root' | 'codebase_id'>,
  store: Pick<IWorkflowStore, 'getCodebase'>
): Promise<string | null | { kind: 'failed'; error: string }> {
  const root = resolveRunStorageRoot(run, null);
  if (root || !run.codebase_id) return root;
  try {
    return resolveRunStorageRoot(run, await store.getCodebase(run.codebase_id));
  } catch (error) {
    return { kind: 'failed', error: `project lookup failed: ${describe(error)}` };
  }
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
  remove: RemovePath = removeTree,
  report: RunFilesReport = emptyReport()
): Promise<RunFilesReport> {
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

/**
 * Younger than this, a run-id path may belong to a run whose row does not exist yet: a
 * container run's frozen source moves to `workflow-source/runs/<id>` before its row is
 * written, and the files sent with a chat message are copied before its start is recorded. The
 * same margin the engine gives an unadopted source capture.
 */
export const ORPHAN_MIN_AGE_MS = STAGED_SOURCE_TTL_MS;

async function children(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
}

/**
 * Run-id paths under every project's run directories whose id names no run and no start that
 * still waits (`readNamedRun`), which has its message's files and its source before its run, and
 * source store entries that no run's link would name once those paths are removed.
 * Projects sit two levels under the workspaces root (`owner/repo`, `_folder/<slug>`,
 * `@cwd/<name>`); symlinked entries are never followed (a run's source link is listed, and
 * removing it unlinks it), and a project root or run directory that links elsewhere is
 * reported in `linked`, not scanned, as is any run-id path, owned or not, that is
 * or holds a link out of the workspace. A run-id path that cannot be classified is in
 * `failed` and listed nowhere else. A run path that changed within
 * {@link ORPHAN_MIN_AGE_MS} is counted in `deferred`, not listed. `projects` scans only
 * those roots, so a caller can keep the projects whose scan succeeded.
 */
export async function findOrphanRunFiles(
  store: NamedRunReads,
  now: number = Date.now(),
  projects?: readonly string[]
): Promise<OrphanRunFiles> {
  const result: OrphanRunFiles = {
    orphans: [],
    linked: [],
    deferred: { paths: [], readyAt: null },
    failed: [],
  };
  let roots = projects;
  if (roots === undefined) {
    const workspace = await workspaceProjects();
    // A listing that removes must not skip what it could not read.
    const [unread] = workspace.unread;
    if (unread) throw unread.error;
    result.linked.push(...workspace.linked);
    roots = workspace.roots;
  }
  const known = new Map<string, boolean>();
  const isOwned = async (id: string): Promise<boolean> => {
    let value = known.get(id);
    if (value === undefined) {
      value = (await readNamedRun(store, id)).kind !== 'missing';
      known.set(id, value);
    }
    return value;
  };
  for (const project of roots) {
    for (const directory of runDirectories(project)) {
      const where = await containment(directory.parent);
      if (where === 'missing') continue;
      if (where === 'contained') await scanRunDirectory(project, directory, isOwned, now, result);
      else result.linked.push({ path: directory.parent, linksTo: where.linksTo });
    }
    await scanSourceStore(project, result);
  }
  return result;
}

/** The run id a run directory's entry is named for, or null when it is not a run's. */
type RunIdOf = (name: string) => string | null;

/**
 * Every project root, two levels under the workspaces root, and the owner directories and
 * project roots there that are not where their names say (`containment`): they are not
 * followed, so their files are not Archon's to scan. A directory that cannot be listed is
 * in `unread` with its error, and discovery goes on with the rest.
 */
export async function workspaceProjects(): Promise<{
  roots: string[];
  linked: { path: string; linksTo: string }[];
  unread: { path: string; error: unknown }[];
}> {
  const workspaces = getArchonWorkspacesPath();
  const found = {
    roots: [] as string[],
    linked: [] as { path: string; linksTo: string }[],
    unread: [] as { path: string; error: unknown }[],
  };
  const list = async (dir: string): Promise<Dirent[]> => {
    try {
      return await children(dir);
    } catch (error) {
      found.unread.push({ path: dir, error });
      return [];
    }
  };
  /** The entry's directory when it is one in place; a link is recorded in `linked`. */
  const place = async (path: string, entry: Dirent): Promise<boolean> => {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) return false;
    const where = await containment(path);
    if (typeof where === 'object') found.linked.push({ path, linksTo: where.linksTo });
    return where === 'contained';
  };
  for (const owner of await list(workspaces)) {
    const ownerPath = join(workspaces, owner.name);
    if (!(await place(ownerPath, owner))) continue;
    for (const project of await list(ownerPath)) {
      const path = join(ownerPath, project.name);
      if (await place(path, project)) found.roots.push(path);
    }
  }
  return found;
}

/**
 * The links among `paths` that lead out of the workspaces root, with where they lead, as
 * `containment` resolves a link. Links that stay inside it are left out: a worktree's
 * dependency links are its own business.
 */
export async function linksOutOfWorkspace(paths: readonly string[]): Promise<LinkedPath[]> {
  if (paths.length === 0) return [];
  const workspaces = await realpath(getArchonWorkspacesPath());
  const outside: LinkedPath[] = [];
  for (const path of paths) {
    const linksTo = await linkTarget(path);
    if (!isPathInside(workspaces, linksTo)) outside.push({ path, linksTo });
  }
  return outside;
}

/**
 * Whether `path` may be removed, and how many bytes it holds: the one check every removal
 * reads, and with it the retention pass (dry run and applied), the orphan scan, the store
 * sweep and the report. A path may go only when it is where its name says (`containment`)
 * and nothing under it is a link that leads out of the workspaces root: removing such a tree
 * would unlink a reference the operator made, so its links are returned instead, to be
 * listed and kept.
 *
 * With `open`, folders under `path` that its run locked are opened for the look inside and
 * then get their modes back (`withFoldersOpen`). Only for a path nothing can still be using:
 * the caller knows that its run has ended. Without it, such a folder fails the check.
 */
export async function removalCandidate(
  path: string,
  { open }: { open: boolean }
): Promise<'missing' | { bytes: number } | { outside: LinkedPath[] }> {
  const where = await containment(path);
  if (where === 'missing') return 'missing';
  if (where !== 'contained') return { outside: [{ path, linksTo: where.linksTo }] };
  const look = async (): Promise<{ bytes: number } | { outside: LinkedPath[] }> => {
    const links: string[] = [];
    const bytes = await pathBytes(path, { links });
    // Resolving a link reads the folder it is in, so it too needs the folders open.
    const outside = await linksOutOfWorkspace(links);
    return outside.length > 0 ? { outside } : { bytes };
  };
  return open ? withFoldersOpen(path, look) : look();
}

/** Windows takes either separator, so a link's target may mix them. */
const SEPARATORS = sep === '/' ? '/' : /[\\/]/;

/**
 * Where a path really leads: its real path or, when it does not exist, as far as it gets,
 * walked one component at a time on disk, in the order the filesystem would. A `..` steps
 * up from where the walk really is, never from the spelling, and a dangling link is followed
 * from where it really sits. The walk ends at the first component that is missing, or at one
 * that is not a directory when more follow, and names that place: nothing past it exists, so
 * no later `.` or `..` can bring the target back inside the workspace. A loop of links is
 * `realpath`'s ELOOP, thrown, so nothing is removed.
 */
async function linkTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const root = parse(path).root;
  let at = root;
  for (const part of path.slice(root.length).split(SEPARATORS)) {
    if (part === '') continue;
    const next = await walkStep(at, part);
    if (typeof next === 'object') return next.end;
    at = next;
  }
  return at;
}

/**
 * One component of `linkTarget`'s walk from `at`, which exists and is real: where the walk
 * stands after it, or `end`, the place the walk stops.
 */
async function walkStep(at: string, part: string): Promise<string | { end: string }> {
  // A path that is not a directory cannot be entered, not even by `.` or `..`.
  if (!(await stat(at)).isDirectory()) return { end: at };
  if (part === '.') return at;
  if (part === '..') return dirname(at);
  const next = join(at, part);
  let info;
  try {
    info = await lstat(next);
  } catch (error) {
    if (isMissing(error)) return { end: next };
    throw error;
  }
  if (!info.isSymbolicLink()) return next;
  try {
    return await realpath(next);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  // A dangling link: walk its target, joined as spelled, because `join` and `resolve` would
  // apply its `..` before the walk can.
  const target = await readlink(next);
  return { end: await linkTarget(isAbsolute(target) ? target : `${at}${sep}${target}`) };
}

/** One of a project's run directories, holding one kind of run file. */
interface RunDirectory {
  parent: string;
  kind: RunFileKind;
  idOf: RunIdOf;
}

/** A project's three run directories. */
function runDirectories(project: string): RunDirectory[] {
  const storage = getStoragePathsForRoot(project);
  const named: RunIdOf = name => name;
  const log: RunIdOf = name => (name.endsWith('.jsonl') ? name.slice(0, -6) : null);
  return [
    { parent: join(storage.artifactsRoot, 'runs'), kind: 'artifacts', idOf: named },
    { parent: sourceRunsDir(project), kind: 'source', idOf: runIdOfSourceDirName },
    { parent: storage.logsDir, kind: 'logs', idOf: log },
  ];
}

function sourceRunsDir(project: string): string {
  return join(getStoragePathsForRoot(project).workflowSourceRoot, 'runs');
}

/**
 * `removalCandidate` for a run path the orphan scan meets, with when the path last changed. A
 * run that is owned may be live, and a recent path may belong to one just starting: a command of
 * either may rely on its locked folder, so only an old path no run or start owns has its opened.
 */
async function scannedCandidate(
  path: string,
  owned: boolean,
  now: number
): Promise<'missing' | (({ bytes: number } | { outside: LinkedPath[] }) & { changed: number })> {
  let changed;
  try {
    changed = (await lstat(path)).mtimeMs;
  } catch (error) {
    if (isMissingPathError(error)) return 'missing';
    throw error;
  }
  const open = !owned && now - changed >= ORPHAN_MIN_AGE_MS;
  const candidate = await removalCandidate(path, { open });
  return candidate === 'missing' ? candidate : { ...candidate, changed };
}

/**
 * Add one run directory's entries to `result`: those that are or hold links out of the
 * workspace as `linked`, those that could not be classified as `failed`, and those with no
 * owner as orphans or deferred.
 */
async function scanRunDirectory(
  project: string,
  { parent, kind, idOf }: RunDirectory,
  isOwned: (id: string) => Promise<boolean>,
  now: number,
  result: OrphanRunFiles
): Promise<void> {
  for (const entry of await children(parent)) {
    const id = idOf(entry.name);
    if (id === null || !RUN_ID_PATTERN.test(id)) continue;
    const path = join(parent, entry.name);
    // A path that is, or holds, a link out of the workspace is shown and never removed,
    // whether or not a run or start owns it: the check retention reads too
    // (`runPathsOutsideWorkspace`). An orphan is listed only when its removal could go ahead.
    let owned;
    let candidate;
    try {
      owned = await isOwned(id);
      candidate = await scannedCandidate(path, owned, now);
    } catch (error) {
      result.failed.push({ path, file: kind, error: describe(error) });
      continue;
    }
    if (candidate === 'missing') continue;
    if ('outside' in candidate) {
      result.linked.push(...candidate.outside);
      continue;
    }
    if (owned) continue;
    const { changed } = candidate;
    const found = { path, project, file: kind, bytes: candidate.bytes };
    if (now - changed >= ORPHAN_MIN_AGE_MS) {
      result.orphans.push({ ...found, kind: 'run' });
      continue;
    }
    const ready = changed + ORPHAN_MIN_AGE_MS;
    result.deferred.paths.push(found);
    const readyAt = new Date(ready).toISOString();
    // ISO times of one format order as text.
    if (result.deferred.readyAt === null || readyAt > result.deferred.readyAt)
      result.deferred.readyAt = readyAt;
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
  result.linked.push(...freed.linked);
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
): Promise<
  | 'missing'
  | { linksTo: string }
  | { entries: { path: string; bytes: number }[]; linked: LinkedPath[] }
> {
  const storeDir = getWorkflowSourceStoreDirForRoot(project);
  const where = await containment(storeDir);
  if (where === 'missing') return 'missing';
  if (where !== 'contained') return { linksTo: where.linksTo };
  const { keeping, linked } = await keptStoreEntries(storeDir);
  const paths = await unreferencedEntries({
    storeDir,
    runsDir: sourceRunsDir(project),
    ignoring: leaving,
    keeping,
  });
  const entries: { path: string; bytes: number }[] = [];
  for (const path of paths) entries.push({ path, bytes: await pathBytes(path) });
  return { entries, linked };
}

/**
 * The store's entries that may not be removed (`removalCandidate`), such as a capture moved
 * elsewhere and linked back: kept out of every listing, withdrawal and removal, with the
 * links that stop them.
 */
async function keptStoreEntries(
  storeDir: string
): Promise<{ keeping: Set<string>; linked: LinkedPath[] }> {
  const kept = { keeping: new Set<string>(), linked: [] as LinkedPath[] };
  for (const entry of await children(storeDir)) {
    const path = join(storeDir, entry.name);
    const candidate = await removalCandidate(path, { open: false });
    if (typeof candidate === 'object' && 'outside' in candidate) {
      kept.keeping.add(path);
      kept.linked.push(...candidate.outside);
    }
  }
  return kept;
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
    const { keeping } = await keptStoreEntries(storeDir);
    withdrawn = await withdrawUnreferencedEntries({
      storeDir,
      runsDir: sourceRunsDir(project),
      keeping,
    });
  } catch (error) {
    report.failed.push({ path: storeDir, error: `not swept: ${describe(error)}` });
    return;
  }
  for (const path of withdrawn)
    if (await removePath(path, report, remove)) report.removedSourceEntries++;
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
