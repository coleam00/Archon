/**
 * Run retention: remove the frozen workflow source, artifacts and log of ended runs past
 * the window, and their disposable provider events (`DISPOSABLE_PROVIDER_EVENT_TYPES`),
 * keeping their rows and every other event: results, asks, audit records and node state.
 *
 * The store decides which runs qualify, with the guards `deleteOldWorkflowRuns` applies,
 * and records each run it hands over as retired before any file goes, so a resume can
 * never start against half-removed files. Removal and its containment check are
 * `removeRunFiles`'s.
 */
import type {
  DeletedWorkflowRun,
  IWorkflowStore,
  RunFilesKeptReason,
} from '@archon/workflows/store';
import { loadRetentionDays } from '../../config/retention-config';
import { getLog } from './log';
import { getRunWorkflowSourceDirForRoot } from '@archon/paths/archon-paths';
import {
  locateRunFiles,
  removeRunPaths,
  runPathsOutsideWorkspace,
  sourceEntriesFreedBy,
  sweepSourceStores,
} from './run-files';
import type { RemovePath } from './run-files';

/**
 * Why a pass left a run's files: a store guard, a run directory linked elsewhere, or a
 * database other Archon homes may share (`runRetentionPass` decides that once per pass).
 */
export type RetentionKeptReason = RunFilesKeptReason | 'outside_workspace' | 'shared_database';

/**
 * Why a pass could not find an eligible run's files: no storage root can be built for it
 * (no trusted root, or an id that is not a run id).
 */
export type RetentionUnlocatedReason = 'no_storage_root';

export interface RetentionReport {
  days: number;
  /** False for a dry run: the bytes are what the pass would free, and nothing was removed. */
  applied: boolean;
  /**
   * Per project storage root, the runs whose files were (or would be) all removed, and the
   * bytes removed, counting those of a run whose removal failed part way.
   */
  projects: { root: string; runs: number; bytes: number }[];
  /** Runs past the window whose files stay, with why. */
  kept: { runId: string; reason: RetentionKeptReason; detail?: string }[];
  /**
   * Paths that could not be checked, removed or measured, with the run and the error. A run
   * with a failed path is not counted in `projects`; the run id stands in for a path that
   * could not be built. A failure of a project's shared source store belongs to no one run.
   */
  failed: { runId?: string; path: string; error: string }[];
  /** Runs whose files this pass could not find, with why; none of them is marked retired. */
  unlocated: { runId: string; reason: RetentionUnlocatedReason }[];
  /**
   * Event rows of runs past the window that were (or would be) removed for good; a failure
   * part way is in `failed` under the path `events`, with the rows removed before it here.
   * The file store keeps every event: its logs are append-only.
   */
  events: { removed: number } | { kept: 'append_only_store' };
}

type RetentionStore = Pick<
  IWorkflowStore,
  | 'listRunFilesRetention'
  | 'retireRunFiles'
  | 'countRunEventsPastRetention'
  | 'deleteRunEventsPastRetention'
  | 'getCodebase'
>;

/**
 * Rows a batch examines, and the pause between batches. One batch is one short transaction,
 * so a pass over millions of rows lets live runs, and on SQLite other processes, write
 * between batches instead of waiting for the whole pass.
 */
const EVENT_BATCH = 2000;
const EVENT_BATCH_PAUSE_MS = 50;

const measureOnly: RemovePath = async () => undefined;

/**
 * Where an eligible run's files are, when all of them can be removed. Whether the run is
 * this install's at all is decided once per pass, by the database kind (`runRetentionPass`).
 * A run whose project lookup or containment check fails goes in the report and is not
 * claimed, so the next pass tries it again. A run with a run directory linked outside the
 * workspace keeps all its files and stays resumable, rather than losing some of them.
 */
async function removableRoot(
  run: DeletedWorkflowRun,
  store: RetentionStore,
  report: RetentionReport
): Promise<{ root: string; paths: string[] } | undefined> {
  let location;
  try {
    location = await locateRunFiles(run, store);
  } catch (error) {
    report.failed.push({ runId: run.id, path: run.id, error: describeError(error) });
    return undefined;
  }
  if (location.kind === 'failed') {
    report.failed.push({ runId: run.id, path: run.id, error: location.error });
    return undefined;
  }
  if (location.kind === 'unlocated') {
    report.unlocated.push({ runId: run.id, reason: 'no_storage_root' });
    return undefined;
  }
  const outside: { path: string; linksTo: string }[] = [];
  let checked = true;
  for (const path of location.paths) {
    try {
      outside.push(...(await runPathsOutsideWorkspace([path])));
    } catch (error) {
      report.failed.push({ runId: run.id, path, error: describeError(error) });
      checked = false;
    }
  }
  if (!checked) return undefined;
  if (outside.length > 0) {
    report.kept.push({
      runId: run.id,
      reason: 'outside_workspace',
      detail: outside.map(({ path, linksTo }) => `${path} is ${linksTo}`).join('; '),
    });
    return undefined;
  }
  return { root: location.root, paths: location.paths };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logReport(report: RetentionReport): void {
  const log = getLog();
  for (const { runId, reason, detail } of report.kept)
    log.info({ runId, reason, detail }, 'run_files.retention_kept');
  for (const { runId, path, error } of report.failed)
    log.error({ runId, path, error }, 'run_files.retention_removal_failed');
  for (const { runId, reason } of report.unlocated)
    log.info({ runId, reason }, 'run_files.retention_unlocated');
  log.info(
    {
      days: report.days,
      applied: report.applied,
      runs: report.projects.reduce((sum, project) => sum + project.runs, 0),
      bytes: report.projects.reduce((sum, project) => sum + project.bytes, 0),
      kept: report.kept.length,
      events: 'removed' in report.events ? report.events.removed : report.events.kept,
      failed: report.failed.length,
      unlocated: report.unlocated.length,
    },
    'run_files.retention_completed'
  );
}

/**
 * Count (in a dry run) or remove the disposable provider events of runs past the window,
 * batch by batch. Event rows live in the one database every home reads, so this runs on
 * PostgreSQL too, unlike file removal. A store failure goes in the report, so the file part still runs.
 */
async function compactRunEvents(
  store: RetentionStore,
  report: RetentionReport
): Promise<RetentionReport['events']> {
  let removed = 0;
  try {
    if (!report.applied) {
      const counted = await store.countRunEventsPastRetention(report.days);
      return counted.kind === 'append_only'
        ? { kept: 'append_only_store' }
        : { removed: counted.events };
    }
    let after: string | null = null;
    do {
      const batch = await store.deleteRunEventsPastRetention(report.days, {
        after,
        limit: EVENT_BATCH,
      });
      if (batch.kind === 'append_only') return { kept: 'append_only_store' };
      removed += batch.events;
      after = batch.next;
      if (after !== null) await new Promise(resolve => setTimeout(resolve, EVENT_BATCH_PAUSE_MS));
    } while (after !== null);
  } catch (error) {
    report.failed.push({ path: 'events', error: describeError(error) });
  }
  if (removed > 0) getLog().info({ events: removed }, 'run_events.retention_removed');
  return { removed };
}

/**
 * One retention pass over every project of the store. With `apply`, retire and remove;
 * without it, report what would go. A path that fails to go is in the report and the pass
 * moves on; only a store failure of the file listing or claim throws.
 */
export async function runRetentionPass(
  store: RetentionStore,
  { days, apply, remove }: { days: number; apply: boolean; remove?: RemovePath }
): Promise<RetentionReport> {
  const { eligible, kept } = await store.listRunFilesRetention(days);
  const report: RetentionReport = {
    days,
    applied: apply,
    projects: [],
    kept: kept.map(({ run, reason }) => ({ runId: run.id, reason })),
    failed: [],
    unlocated: [],
    events: { removed: 0 },
  };
  report.events = await compactRunEvents(store, report);
  // On PostgreSQL several Archon homes may share the database, and nothing records which
  // home ran a run, so no run is provably this install's: keep every one. A SQLite database
  // and the file store live in this home, so every run in them is this install's. A
  // home-owner record that lets PostgreSQL installs retire their own runs is a later item.
  // Loaded here so a file-store wake does not load the database adapters.
  if ((await import('../../db/connection')).getDatabaseType() === 'postgresql') {
    report.kept.push(
      ...eligible.map(run => ({ runId: run.id, reason: 'shared_database' as const }))
    );
    logReport(report);
    return report;
  }
  let removable: Removable[] = [];
  for (const run of eligible) {
    const location = await removableRoot(run, store, report);
    if (location !== undefined) removable.push({ run, ...location });
  }
  if (apply && removable.length > 0) {
    const { runIds } = await store.retireRunFiles(
      removable.map(({ run }) => run.id),
      days
    );
    // A run resumed, or retired by another pass, since the listing is not this pass's.
    const claimed = new Set(runIds);
    removable = removable.filter(({ run }) => claimed.has(run.id));
  }
  report.projects = await removeFiles(removable, report, remove);
  logReport(report);
  return report;
}

type Removable = { run: DeletedWorkflowRun; root: string; paths: string[] };

/**
 * Remove (in a dry run, measure) each run's paths one run at a time, then what each
 * project's shared source store frees; adds failures to `report` and returns the totals.
 */
async function removeFiles(
  removable: readonly Removable[],
  report: RetentionReport,
  remove: RemovePath | undefined
): Promise<RetentionReport['projects']> {
  const projects = new Map<string, { runs: number; bytes: number }>();
  for (const { run, root, paths } of removable) {
    const files = await removeRunPaths(paths, report.applied ? remove : measureOnly);
    report.failed.push(...files.failed.map(failure => ({ runId: run.id, ...failure })));
    const project = projects.get(root) ?? { runs: 0, bytes: 0 };
    project.bytes += files.removedBytes;
    // A run counts only when every one of its paths went (or would go).
    if (files.failed.length === 0) project.runs++;
    projects.set(root, project);
    if (report.applied && files.failed.length === 0)
      getLog().info({ runId: run.id, bytes: files.removedBytes }, 'run_files.retired');
  }
  for (const [root, project] of projects)
    project.bytes += await storeBytes(root, removable, report, remove);
  return [...projects].map(([root, project]) => ({ root, ...project }));
}

/**
 * A run's frozen source path links into its project's shared source store, so removing it
 * frees the store entry only when no other run links to that entry. Applied, the project's
 * store is swept once. A dry run must not sweep, because withdrawal moves entries even with
 * a no-op remove; it measures what the sweep would free instead.
 */
async function storeBytes(
  root: string,
  removable: readonly Removable[],
  report: RetentionReport,
  remove: RemovePath | undefined
): Promise<number> {
  if (report.applied) {
    const swept = await sweepSourceStores([root], remove);
    report.failed.push(...swept.failed);
    return swept.removedBytes;
  }
  const leaving = new Set(
    removable
      .filter(item => item.root === root)
      .map(item => getRunWorkflowSourceDirForRoot(root, item.run.id))
  );
  try {
    const freed = await sourceEntriesFreedBy(root, leaving);
    if (freed === 'missing') return 0;
    if ('linksTo' in freed) {
      report.failed.push({
        path: root,
        error: `source store not swept: it is ${freed.linksTo}, outside the project workspace`,
      });
      return 0;
    }
    return freed.entries.reduce((sum, entry) => sum + entry.bytes, 0);
  } catch (error) {
    report.failed.push({ path: root, error: `source store not measured: ${describeError(error)}` });
    return 0;
  }
}

/**
 * The unattended pass `archon serve` and `archon workflow wake --watch` run: the window
 * from `retention.days`, applied. Undefined when retention is off, without building the
 * store.
 */
export async function runConfiguredRetention(
  store: () => Promise<RetentionStore>
): Promise<RetentionReport | undefined> {
  const days = await loadRetentionDays();
  if (days === false) return undefined;
  return runRetentionPass(await store(), { days, apply: true });
}
