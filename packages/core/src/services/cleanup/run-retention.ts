/**
 * Run-file retention: remove the frozen workflow source, artifacts and log of ended runs
 * past the window, keeping their rows and events.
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
import { locateRunFiles, removeRunFiles, runPathsOutsideWorkspace } from './run-files';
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
   * could not be built.
   */
  failed: { runId: string; path: string; error: string }[];
  /** Runs whose files this pass could not find, with why; none of them is marked retired. */
  unlocated: { runId: string; reason: RetentionUnlocatedReason }[];
}

type RetentionStore = Pick<
  IWorkflowStore,
  'listRunFilesRetention' | 'retireRunFiles' | 'getCodebase'
>;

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
): Promise<string | undefined> {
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
  return location.root;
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
      failed: report.failed.length,
      unlocated: report.unlocated.length,
    },
    'run_files.retention_completed'
  );
}

/**
 * One retention pass over every project of the store. With `apply`, retire and remove;
 * without it, report what would go. A path that fails to go is in the report and the pass
 * moves on; only a store failure throws.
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
  };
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
  let removable: { run: DeletedWorkflowRun; root: string }[] = [];
  for (const run of eligible) {
    const root = await removableRoot(run, store, report);
    if (root !== undefined) removable.push({ run, root });
  }
  if (apply && removable.length > 0) {
    const { runs } = await store.retireRunFiles(
      removable.map(({ run }) => run.id),
      days
    );
    // A run resumed, or retired by another pass, since the listing is not this pass's.
    const claimed = new Set(runs.map(run => run.id));
    removable = removable.filter(({ run }) => claimed.has(run.id));
  }
  report.projects = await removeFiles(removable, store, report, apply ? remove : measureOnly);
  logReport(report);
  return report;
}

/**
 * Remove (or, with `measureOnly`, measure) each run's files one run at a time, adding
 * failures to `report`; returns the per-project totals.
 */
async function removeFiles(
  removable: readonly { run: DeletedWorkflowRun; root: string }[],
  store: RetentionStore,
  report: RetentionReport,
  remove: RemovePath | undefined
): Promise<RetentionReport['projects']> {
  const projects = new Map<string, { runs: number; bytes: number }>();
  for (const { run, root } of removable) {
    const files = await removeRunFiles([run], store, remove);
    report.failed.push(...files.failed.map(failure => ({ runId: run.id, ...failure })));
    report.unlocated.push(
      ...files.unlocated.map(runId => ({ runId, reason: 'no_storage_root' as const }))
    );
    const project = projects.get(root) ?? { runs: 0, bytes: 0 };
    project.bytes += files.removedBytes;
    // A run counts only when every one of its paths went (or would go).
    const whole = files.failed.length === 0 && files.unlocated.length === 0;
    if (whole) project.runs++;
    projects.set(root, project);
    if (report.applied && whole)
      getLog().info({ runId: run.id, bytes: files.removedBytes }, 'run_files.retired');
  }
  return [...projects].map(([root, project]) => ({ root, ...project }));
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
