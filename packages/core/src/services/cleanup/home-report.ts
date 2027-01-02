/**
 * What the Archon home holds, per project and kind of file, and how much of it the next
 * retention pass would free.
 *
 * Read-only: this module removes, moves and records nothing, and it reads the store opened
 * for inspection (`openStoreForInspection`). The pass's dry run and the orphan scan may open a
 * folder that an ended run locked, and put its mode back (`removalCandidate`). It composes the
 * cleanup service's own reads, so the report cannot disagree with them:
 * - what the next pass frees is `runRetentionPass`'s dry run, never applied;
 * - files no recorded run owns are `findOrphanRunFiles`'s;
 * - every size is `pathBytes`, the walk removal measures with; the paths the dry run counted
 *   keep the size it gave them and are not read again, since it can look into a folder that
 *   an ended run locked and the other reads cannot. A path this report's own walks cannot
 *   read is listed in `failed` and the rest is counted, where removal's walk fails;
 * - whether a path is where its name says is `containment`'s answer, the one discovery, the
 *   orphan scan and retention read; a path that is not is listed and never measured;
 * - whether a path may be removed is `removalCandidate`'s answer, which every removal, the
 *   pass and the orphan scan read: a tree holding a link out of the workspace never goes;
 * - which project a run's event rows belong to is `runStorageRoot`, the rule its files use.
 */
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  getArchonHome,
  getArchonWorkspacesPath,
  getArchonWorktreesPath,
  getStoragePathsForRoot,
  isPathInside,
  projectKeyForStorageRoot,
} from '@archon/paths/archon-paths';
import { pathBytes } from '@archon/paths/path-bytes';
import { isMissingPathError } from '@archon/paths/missing-path';
import { loadRetentionDays } from '../../config/retention-config';
import type { ArchonStoreKind } from '@archon/paths';
import type { RegisteredProject } from '@archon/workflows/schemas/registered-project';
import {
  containment,
  findOrphanRunFiles,
  linksOutOfWorkspace,
  runStorageRoot,
  workspaceProjects,
} from './run-files';
import type { LinkedPath, OrphanRunFiles, RetentionReport, RunFileKind } from './reports';
import { runRetentionPass } from './run-retention';
import type { StoreInspection, StoreStorage } from './store-inspection';

/** The kinds of file a project holds: the three kinds of run file, worktrees, and the rest. */
export type HomeCategory = RunFileKind | 'worktrees' | 'other';

export const HOME_CATEGORIES: readonly HomeCategory[] = [
  'source',
  'artifacts',
  'logs',
  'worktrees',
  'other',
];

/**
 * One category's bytes and what they are. `eligible`, `orphan`, `recent` and `held` add up
 * to `total`.
 */
export interface CategoryBytes {
  total: number;
  /** What the next retention pass would free: what its dry run found it can remove. */
  eligible: number;
  /** Files of no recorded run, which `archon workflow cleanup --orphans` lists. */
  orphan: number;
  /** Files of no recorded run changed too recently to call orphans; they may be a new run's. */
  recent: number;
  /** Everything else: files of kept runs, worktrees, and what no pass removes. */
  held: number;
  /** False when a path in it could not be read; its path and error are in `failed`. */
  complete: boolean;
}

export interface HomeProject {
  root: string;
  /** `owner/repo`, `_folder/<slug>` or `@cwd/<name>`. */
  key: string;
  /** The registered project that has the key now; null when none does. */
  project: RegisteredProject | null;
  total: number;
  categories: Record<HomeCategory, CategoryBytes>;
  /** Runs the next pass would clear whole. */
  eligibleRuns: number;
  /** Event rows of the runs whose files are under this project; retention keeps them all. */
  events: number;
  outside: LinkedPath[];
}

export interface HomeReport {
  home: string;
  /** The home's size: its projects, legacy worktrees, store (when it is in the home) and `other`. */
  total: number;
  /** The retention window, or false when retention is off. */
  days: number | false;
  /**
   * The store. Its bytes are shared by every project and cannot be split between them;
   * retention keeps every run's row.
   */
  store: {
    kind: ArchonStoreKind;
    bytes: number;
    events: number;
    /** False for PostgreSQL: its bytes are not part of the home's. */
    inHome: boolean;
    /**
     * Event rows not counted in a measured project: of runs with no row, of runs no project
     * storage root can be found for, and of projects whose root links elsewhere.
     */
    unattributedEvents: number;
    /** Archived event rows of already-deleted runs, which `workflow cleanup --days <n> --yes` removes. */
    orphanedArchivedEvents: number;
    /**
     * The event rows the next pass removes (its dry run's own count), or that the store keeps
     * every event (the file store's logs are append-only); null when retention is off.
     */
    nextPass: RetentionReport['events'] | null;
  };
  /** Legacy worktrees under `<home>/worktrees`, outside any project. */
  globalWorktrees: number;
  /** What the home holds besides its projects, its store and its legacy worktrees. */
  other: number;
  projects: HomeProject[];
  /** Project roots that link elsewhere: never followed or measured. */
  outside: LinkedPath[];
  /** Each category summed over the projects. */
  totals: Record<HomeCategory, CategoryBytes>;
  kept: RetentionReport['kept'];
  unlocated: RetentionReport['unlocated'];
  /** Paths the pass could not check or remove, and paths this report could not read. */
  failed: RetentionReport['failed'];
  /** False when anything is in `failed`: some figures are smaller than what is on disk. */
  complete: boolean;
}

function emptyCategories(): Record<HomeCategory, CategoryBytes> {
  const empty = (): CategoryBytes => ({
    total: 0,
    eligible: 0,
    orphan: 0,
    recent: 0,
    held: 0,
    complete: true,
  });
  return {
    source: empty(),
    artifacts: empty(),
    logs: empty(),
    worktrees: empty(),
    other: empty(),
  };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildStoreSummary(
  inspection: StoreInspection,
  storage: StoreStorage,
  inHome: boolean,
  projects: readonly HomeProject[],
  retention: RetentionReport | undefined
): HomeReport['store'] {
  return {
    kind: inspection.kind,
    bytes: storage.bytes,
    events: storage.events,
    inHome,
    unattributedEvents: storage.events - projects.reduce((sum, project) => sum + project.events, 0),
    orphanedArchivedEvents: storage.orphanedArchivedEvents ?? 0,
    nextPass: retention?.events ?? null,
  };
}

/** Measure the home. Reads only, through a store opened for inspection. */
export async function readHomeReport(
  inspection: StoreInspection,
  now: number = Date.now()
): Promise<HomeReport> {
  const { store } = inspection;
  const days = await loadRetentionDays();
  const retention =
    days === false ? undefined : await runRetentionPass(store, { days, apply: false });
  const failed: RetentionReport['failed'] = [...(retention?.failed ?? [])];
  const measure = measurer(failed);

  const storage = await inspection.measure();
  const workspace = await workspaceProjects();
  for (const { path, error } of workspace.unread)
    failed.push({ path, error: `not listed: ${describeError(error)}` });
  const eventsByRoot = await eventsByProject(storage, store, failed);

  // Every project the home has, the pass reached, or event rows name, each decided once by
  // where it is on disk: a root that links elsewhere is listed and never measured.
  const candidates = new Set([...workspace.roots, ...eventsByRoot.keys()]);
  for (const { root } of retention?.projects ?? []) candidates.add(root);
  const outside = [...workspace.linked];
  const projects: HomeProject[] = [];
  for (const root of [...candidates].sort()) {
    const found = await reportProject(root, {
      store,
      now,
      retention,
      eventsByRoot,
      measure,
      failed,
    });
    if (found === undefined) continue;
    if ('linksTo' in found) {
      if (!outside.some(entry => entry.path === found.path)) outside.push(found);
      continue;
    }
    projects.push(found);
  }

  const totals = sumCategories(projects);

  // The home's own walk skips what was measured on its own, so nothing is counted twice.
  const home = getArchonHome();
  const globalWorktreesPath = getArchonWorktreesPath();
  const storeInHome = storage.paths.filter(path => isPathInside(home, path));
  const { bytes: globalWorktrees } = await measure(globalWorktreesPath);
  const measured = projects.map(project => project.root);
  const { bytes: other } = await measure(home, {
    skip: new Set([...measured, globalWorktreesPath, ...storeInHome]),
  });
  const inHome = storeInHome.length > 0;
  const projectBytes = projects.reduce((sum, project) => sum + project.total, 0);

  return {
    home,
    total: other + projectBytes + globalWorktrees + (inHome ? storage.bytes : 0),
    days,
    store: buildStoreSummary(inspection, storage, inHome, projects, retention),
    globalWorktrees,
    other,
    projects,
    outside,
    totals,
    kept: retention?.kept ?? [],
    unlocated: retention?.unlocated ?? [],
    failed,
    complete: failed.length === 0,
  };
}

/** What could be read of a path, and whether that was all of it. */
interface Measured {
  bytes: number;
  complete: boolean;
}

/**
 * `pathBytes` that counts what it can read and lists each path it cannot in `failed`, once:
 * discovery or a project's own read may have listed the same path already.
 */
function measurer(
  failed: RetentionReport['failed']
): (path: string, walk?: { links?: string[]; skip?: ReadonlySet<string> }) => Promise<Measured> {
  return async (path, walk) => {
    const unread = new Map<string, unknown>();
    const bytes = await pathBytes(path, { ...walk, unread });
    for (const [at, error] of unread)
      if (!failed.some(entry => entry.path === at))
        failed.push({ path: at, error: `not measured: ${describeError(error)}` });
    return { bytes, complete: unread.size === 0 };
  };
}

/** `measurer`'s walk of a path in a project: what it skips, and the links it adds to. */
type MeasureInProject = (
  path: string,
  walk: { links: string[]; skip: ReadonlySet<string> }
) => Promise<Measured>;

/** What the pass's dry run found it can free of a project. */
type FreedByPass = Omit<RetentionReport['projects'][number], 'root' | 'bytes'>;

const NOTHING_FREED: FreedByPass = {
  runs: 0,
  byKind: { artifacts: 0, logs: 0, source: 0 },
  runPaths: [],
  sourceEntries: [],
};

/** What `readHomeReport` hands each project. */
interface ProjectContext {
  store: StoreInspection['store'];
  now: number;
  retention: RetentionReport | undefined;
  eventsByRoot: ReadonlyMap<string, number>;
  measure: MeasureInProject;
  failed: RetentionReport['failed'];
}

/**
 * One project's report, or the link its root is (decided by `containment`, never measured),
 * or nothing when its root could not be checked or read.
 */
async function reportProject(
  root: string,
  { store, now, retention, eventsByRoot, measure, failed }: ProjectContext
): Promise<HomeProject | LinkedPath | undefined> {
  let where;
  try {
    where = await containment(root);
  } catch (error) {
    failed.push({ path: root, error: `not checked: ${describeError(error)}` });
    return undefined;
  }
  if (typeof where === 'object') return { path: root, linksTo: where.linksTo };
  const eligible = retention?.projects.find(entry => entry.root === root) ?? NOTHING_FREED;
  // What the pass frees, already measured by its dry run.
  const counted = new Set([...eligible.runPaths, ...eligible.sourceEntries]);
  const project = await measureProject(root, counted, measure, failed);
  if (project === undefined) return undefined;
  const { categories } = project;
  let orphans: OrphanRunFiles | undefined;
  try {
    orphans = await findOrphanRunFiles(store, now, [root]);
  } catch (error) {
    failed.push({
      path: root,
      error: `files of no recorded run not scanned: ${describeError(error)}`,
    });
    for (const kind of ['artifacts', 'logs', 'source'] as const) categories[kind].complete = false;
  }
  fillParts(categories, eligible, counted, orphans);
  // A run path the scan could not classify is listed nowhere, so its bytes stay in `held`,
  // unless the pass counted it.
  const unclassified = (orphans?.failed ?? []).filter(({ path }) => !counted.has(path));
  for (const { path, file, error } of unclassified) {
    failed.push({ path, error: `not classified: ${error}` });
    categories[file].complete = false;
  }
  for (const linked of orphans?.linked ?? [])
    if (!project.outside.some(entry => entry.path === linked.path)) project.outside.push(linked);
  const key = projectKeyForStorageRoot(root);
  return {
    root,
    key,
    project: await store.getProjectByKey(key),
    total: Object.values(categories).reduce((sum, bytes) => sum + bytes.total, 0),
    categories,
    eligibleRuns: eligible.runs,
    events: eventsByRoot.get(root) ?? 0,
    outside: project.outside,
  };
}

/**
 * Event rows per project storage root, by the rule that places a run's files
 * (`runStorageRoot`). Rows of runs no root inside the workspaces root can be found for are
 * left out, to be counted as unattributed.
 */
async function eventsByProject(
  storage: StoreStorage,
  store: StoreInspection['store'],
  failed: RetentionReport['failed']
): Promise<Map<string, number>> {
  const eventsByRoot = new Map<string, number>();
  for (const owner of storage.eventsByOwner) {
    const root = await runStorageRoot(owner, store);
    if (typeof root === 'string' && isPathInside(getArchonWorkspacesPath(), root))
      eventsByRoot.set(root, (eventsByRoot.get(root) ?? 0) + owner.events);
    if (root !== null && typeof root === 'object')
      failed.push({ path: `codebase ${owner.codebase_id ?? ''}`, error: root.error });
  }
  return eventsByRoot;
}

/**
 * A project's eligible, orphan, recent and held parts, from the pass and the orphan scan. The
 * eligible bytes, of the paths in `counted`, join the totals here: `measureProject` skips them.
 */
function fillParts(
  categories: Record<HomeCategory, CategoryBytes>,
  eligible: FreedByPass,
  counted: ReadonlySet<string>,
  orphans: OrphanRunFiles | undefined
): void {
  for (const kind of ['artifacts', 'logs', 'source'] as const) {
    categories[kind].eligible = eligible.byKind[kind];
    categories[kind].total += categories[kind].eligible;
  }
  // The pass's sweep frees a store entry no link names today; the orphan scan lists it too.
  // It is counted once, as eligible, where the pass frees it.
  for (const orphan of orphans?.orphans ?? [])
    if (!counted.has(orphan.path)) categories[orphan.file].orphan += orphan.bytes;
  for (const recent of orphans?.deferred.paths ?? [])
    categories[recent.file].recent += recent.bytes;
  // Files written between two reads can make the parts exceed the whole.
  for (const bytes of Object.values(categories))
    bytes.held = Math.max(0, bytes.total - bytes.eligible - bytes.orphan - bytes.recent);
}

/** Each category summed over the projects. */
function sumCategories(projects: readonly HomeProject[]): Record<HomeCategory, CategoryBytes> {
  const totals = emptyCategories();
  for (const project of projects)
    for (const category of HOME_CATEGORIES) {
      const sum = totals[category];
      const part = project.categories[category];
      sum.total += part.total;
      sum.eligible += part.eligible;
      sum.orphan += part.orphan;
      sum.recent += part.recent;
      sum.held += part.held;
      sum.complete &&= part.complete;
    }
  return totals;
}

/**
 * A project's categories, from its top-level entries: a category's directory is its
 * total, and every other entry, with the root's own, is `other`, so the categories add up
 * to the project. Paths in `counted` are left out, for `fillParts` to add. A category
 * directory that links elsewhere is listed, and counts as the link itself, and so is any link
 * under the project that leads out of the workspaces root, such as one inside a worktree.
 */
async function measureProject(
  root: string,
  counted: ReadonlySet<string>,
  measure: MeasureInProject,
  failed: RetentionReport['failed']
): Promise<{ categories: Record<HomeCategory, CategoryBytes>; outside: LinkedPath[] } | undefined> {
  const categories = emptyCategories();
  const outside: LinkedPath[] = [];
  let names: string[];
  try {
    categories.other.total = (await lstat(root)).size;
    names = await readdir(root);
  } catch (error) {
    // A root the pass or event rows name may have no directory: nothing is on disk for it.
    if (isMissingPathError(error)) return { categories, outside };
    failed.push({ path: root, error: `not measured: ${describeError(error)}` });
    return undefined;
  }
  const storage = getStoragePathsForRoot(root);
  const dirs = new Map<string, Exclude<HomeCategory, 'other'>>([
    [storage.workflowSourceRoot, 'source'],
    [storage.artifactsRoot, 'artifacts'],
    [storage.logsDir, 'logs'],
    [storage.worktreesDir, 'worktrees'],
  ]);
  // Every link the walk passes, in worktrees and everywhere else under the project.
  const links: string[] = [];
  for (const name of names) {
    const path = join(root, name);
    const category = dirs.get(path) ?? 'other';
    if (category !== 'other') {
      let where;
      try {
        where = await containment(path);
      } catch (error) {
        failed.push({ path, error: `not checked: ${describeError(error)}` });
        categories[category].complete = false;
        continue;
      }
      if (where === 'missing') continue;
      // Measured all the same: a link counts as the link, never what it names.
      if (where !== 'contained') outside.push({ path, linksTo: where.linksTo });
    }
    const { bytes, complete } = await measure(path, { links, skip: counted });
    categories[category].total += bytes;
    categories[category].complete &&= complete;
  }
  try {
    for (const link of await linksOutOfWorkspace(links))
      if (!outside.some(entry => entry.path === link.path)) outside.push(link);
  } catch (error) {
    failed.push({ path: root, error: `links not checked: ${describeError(error)}` });
  }
  return { categories, outside };
}
