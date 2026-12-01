/**
 * What the Archon home holds, per project and kind of file, and how much of it the next
 * retention pass would free.
 *
 * Read-only: this module removes, moves and records nothing. It composes the cleanup
 * service's own reads, so the report cannot disagree with them:
 * - what the next pass frees is `runRetentionPass`'s dry run, never applied;
 * - files no recorded run owns are `findOrphanRunFiles`'s;
 * - every size is `pathBytes`, the walk removal measures with;
 * - a directory that links outside the workspaces root is `containment`'s answer, listed
 *   and never measured.
 */
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  getArchonHome,
  getArchonWorktreesPath,
  getStoragePathsForRoot,
  isPathInside,
  projectKeyForStorageRoot,
} from '@archon/paths/archon-paths';
import { pathBytes } from '@archon/paths/path-bytes';
import type { IWorkflowStore } from '@archon/workflows/store';
import { loadRetentionDays } from '../../config/retention-config';
import { loadOpenedStoreKind, type OpenedStoreKind } from '../../config/store-selection';
import {
  containment,
  findOrphanRunFiles,
  projectRoots,
  sourceEntriesFreedBy,
  type RunFileKind,
} from './run-files';
import { runRetentionPass, type RetentionReport } from './run-retention';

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
  /** What the next retention pass would free. */
  eligible: number;
  /** Files of no recorded run, which `archon workflow cleanup --orphans` lists. */
  orphan: number;
  /** Files of no recorded run changed too recently to call orphans; they may be a new run's. */
  recent: number;
  /** Everything else: files of kept runs, worktrees, and what no pass removes. */
  held: number;
}

export interface HomeProject {
  root: string;
  /** `owner/repo`, `_folder/<slug>` or `@cwd/<name>`. */
  key: string;
  total: number;
  categories: Record<HomeCategory, CategoryBytes>;
  /** Runs the next pass would clear whole. */
  eligibleRuns: number;
  /** Directories that link outside the workspaces root: listed, never measured. */
  outside: { path: string; linksTo: string }[];
}

export interface HomeReport {
  home: string;
  total: number;
  /** The retention window, or false when retention is off. */
  days: number | false;
  store: { kind: OpenedStoreKind; bytes: number; events: number };
  /** Legacy worktrees under `<home>/worktrees`, outside any project. */
  globalWorktrees: number;
  /** What the home holds besides its projects, its store and its legacy worktrees. */
  other: number;
  projects: HomeProject[];
  /** Each category summed over the projects. */
  totals: Record<HomeCategory, CategoryBytes>;
  kept: RetentionReport['kept'];
  unlocated: RetentionReport['unlocated'];
  /** Paths the pass could not check or measure, and paths this report could not measure. */
  failed: RetentionReport['failed'];
  /**
   * True when a part measured larger than the whole it belongs to, because files were
   * written between the two reads. The remainder it made negative was set to 0.
   */
  measuredWhileChanging: boolean;
}

type HomeReportStore = Pick<
  IWorkflowStore,
  'listRunFilesRetention' | 'retireRunFiles' | 'getCodebase' | 'getWorkflowRun' | 'measureStorage'
>;

function emptyBytes(): CategoryBytes {
  return { total: 0, eligible: 0, orphan: 0, recent: 0, held: 0 };
}

function emptyCategories(): Record<HomeCategory, CategoryBytes> {
  return {
    source: emptyBytes(),
    artifacts: emptyBytes(),
    logs: emptyBytes(),
    worktrees: emptyBytes(),
    other: emptyBytes(),
  };
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Measure the home. `store` is read: `retireRunFiles` is in its type only because the
 * retention pass's is, and a dry run never calls it.
 */
export async function readHomeReport(
  store: HomeReportStore,
  now: number = Date.now()
): Promise<HomeReport> {
  const days = await loadRetentionDays();
  const retention =
    days === false ? undefined : await runRetentionPass(store, { days, apply: false });
  const orphans = await findOrphanRunFiles(store, now);
  const failed: RetentionReport['failed'] = [...(retention?.failed ?? [])];
  let changing = false;
  /** `whole` less `parts`, or 0 and flagged when the parts were measured larger. */
  const remainder = (whole: number, parts: number): number => {
    if (parts <= whole) return whole - parts;
    changing = true;
    return 0;
  };
  /** The root's own size and its entries' names; nothing when it is gone. */
  const topLevel = async (root: string): Promise<{ size: number; names: string[] } | 'failed'> => {
    try {
      return { size: (await lstat(root)).size, names: await readdir(root) };
    } catch (error) {
      if (isNotFound(error)) return { size: 0, names: [] };
      failed.push({ path: root, error: `not measured: ${describeError(error)}` });
      return 'failed';
    }
  };
  const measure = async (path: string): Promise<number> => {
    try {
      return await pathBytes(path);
    } catch (error) {
      failed.push({ path, error: `not measured: ${describeError(error)}` });
      return 0;
    }
  };

  // Every project the home has, the pass reached or the orphan scan found.
  const roots = new Set(await projectRoots());
  for (const { root } of retention?.projects ?? []) roots.add(root);
  for (const { project } of [...orphans.orphans, ...orphans.deferred.paths]) roots.add(project);

  const projects: HomeProject[] = [];
  for (const root of [...roots].sort()) {
    const eligible = retention?.projects.find(project => project.root === root);
    // A store entry no link names today is listed as an orphan, and the pass's sweep of a
    // project it reached frees it too: count it once, as eligible, where the pass frees it.
    let freedBySweep = new Set<string>();
    if (eligible) {
      try {
        const freed = await sourceEntriesFreedBy(root, new Set());
        if (typeof freed === 'object' && 'entries' in freed)
          freedBySweep = new Set(freed.entries.map(entry => entry.path));
      } catch (error) {
        failed.push({ path: root, error: `source store not measured: ${describeError(error)}` });
      }
    }
    const categories = emptyCategories();
    const outside = orphans.linked.filter(({ path }) => isPathInside(root, path));
    const storage = getStoragePathsForRoot(root);
    const dirs = new Map<string, Exclude<HomeCategory, 'other'>>([
      [storage.workflowSourceRoot, 'source'],
      [storage.artifactsRoot, 'artifacts'],
      [storage.logsDir, 'logs'],
      [storage.worktreesDir, 'worktrees'],
    ]);
    // Each top-level entry is walked once: a category's directory is its total, and every
    // other entry, with the root's own, is `other`, so the categories add up to the project.
    const top = await topLevel(root);
    if (top === 'failed') continue;
    categories.other.total = top.size;
    for (const name of top.names) {
      const path = join(root, name);
      const category = dirs.get(path);
      if (category === undefined) {
        categories.other.total += await measure(path);
        continue;
      }
      let where;
      try {
        where = await containment(path);
      } catch (error) {
        failed.push({ path, error: `not checked: ${describeError(error)}` });
        continue;
      }
      if (where === 'missing') continue;
      if (where !== 'contained') {
        if (!outside.some(entry => entry.path === path))
          outside.push({ path, linksTo: where.linksTo });
        continue;
      }
      categories[category].total = await measure(path);
    }
    const total = Object.values(categories).reduce((sum, bytes) => sum + bytes.total, 0);

    for (const kind of ['artifacts', 'logs', 'source'] as const)
      categories[kind].eligible = eligible?.byKind[kind] ?? 0;
    for (const orphan of orphans.orphans)
      if (orphan.project === root && !freedBySweep.has(orphan.path))
        categories[orphan.file].orphan += orphan.bytes;
    for (const recent of orphans.deferred.paths)
      if (recent.project === root) categories[recent.file].recent += recent.bytes;
    for (const bytes of Object.values(categories))
      bytes.held = remainder(bytes.total, bytes.eligible + bytes.orphan + bytes.recent);

    projects.push({
      root,
      key: projectKeyForStorageRoot(root),
      total,
      categories,
      eligibleRuns: eligible?.runs ?? 0,
      outside,
    });
  }

  const totals = emptyCategories();
  for (const project of projects)
    for (const category of HOME_CATEGORIES)
      for (const part of ['total', 'eligible', 'orphan', 'recent', 'held'] as const)
        totals[category][part] += project.categories[category][part];

  const kind = await loadOpenedStoreKind();
  const measured = await store.measureStorage();
  const globalWorktrees = await measure(getArchonWorktreesPath());
  const home = getArchonHome();
  const homeTotal = await measure(home);
  // A SQLite database and the file store live in this home; a PostgreSQL database does not.
  const storeInHome = kind === 'postgresql' ? 0 : measured.bytes;
  const projectBytes = projects.reduce((sum, project) => sum + project.total, 0);

  return {
    home,
    total: homeTotal,
    days,
    store: { kind, ...measured },
    globalWorktrees,
    other: remainder(homeTotal, projectBytes + globalWorktrees + storeInHome),
    projects,
    totals,
    kept: retention?.kept ?? [],
    unlocated: retention?.unlocated ?? [],
    failed,
    measuredWhileChanging: changing,
  };
}
