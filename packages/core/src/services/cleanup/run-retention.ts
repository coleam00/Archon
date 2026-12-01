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

/** Why a pass left a run's files: a store guard, or a run directory linked elsewhere. */
export type RetentionKeptReason = RunFilesKeptReason | 'outside_workspace';

export interface RetentionReport {
  days: number;
  /** False for a dry run: the bytes are what the pass would free, and nothing was removed. */
  applied: boolean;
  /** Per project storage root, the runs whose files were (or would be) removed. */
  projects: { root: string; runs: number; bytes: number }[];
  /** Runs past the window whose files stay, with why. */
  kept: { runId: string; reason: RetentionKeptReason; detail?: string }[];
  /** Paths that could not be removed or measured, with the error. */
  failed: { path: string; error: string }[];
  /** Runs whose files cannot be located: no trusted root, or an id that is not a run id. */
  unlocated: string[];
}

type RetentionStore = Pick<
  IWorkflowStore,
  'listRunFilesRetention' | 'retireRunFiles' | 'getCodebase'
>;

const measureOnly: RemovePath = async () => undefined;

/**
 * The eligible runs whose files can all be removed, with their project root. A run whose
 * project lookup fails, or that cannot be located, goes in the report and is not claimed.
 * A run with a run directory linked outside the workspace keeps all its files and stays
 * resumable, rather than losing some of them.
 */
async function removableRuns(
  eligible: readonly DeletedWorkflowRun[],
  store: RetentionStore,
  report: RetentionReport
): Promise<{ run: DeletedWorkflowRun; root: string }[]> {
  const removable: { run: DeletedWorkflowRun; root: string }[] = [];
  for (const run of eligible) {
    const location = await locateRunFiles(run, store);
    if (location.kind === 'failed') report.failed.push({ path: run.id, error: location.error });
    else if (location.kind === 'unlocated') report.unlocated.push(run.id);
    else {
      const outside = await runPathsOutsideWorkspace(location.paths);
      if (outside.length === 0) removable.push({ run, root: location.root });
      else
        report.kept.push({
          runId: run.id,
          reason: 'outside_workspace',
          detail: outside.map(({ path, linksTo }) => `${path} is ${linksTo}`).join('; '),
        });
    }
  }
  return removable;
}

function logReport(report: RetentionReport): void {
  const log = getLog();
  for (const { runId, reason, detail } of report.kept)
    log.info({ runId, reason, detail }, 'run_files.retention_kept');
  for (const { path, error } of report.failed)
    log.error({ path, error }, 'run_files.retention_removal_failed');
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
  let removable = await removableRuns(eligible, store, report);
  if (apply && removable.length > 0) {
    const { runs } = await store.retireRunFiles(
      removable.map(({ run }) => run.id),
      days
    );
    // A run resumed, or retired by another pass, since the listing is not this pass's.
    const claimed = new Set(runs.map(run => run.id));
    removable = removable.filter(({ run }) => claimed.has(run.id));
  }
  const projects = new Map<string, { runs: number; bytes: number }>();
  for (const { run, root } of removable) {
    const files = await removeRunFiles([run], store, apply ? remove : measureOnly);
    report.failed.push(...files.failed);
    report.unlocated.push(...files.unlocated);
    const project = projects.get(root) ?? { runs: 0, bytes: 0 };
    project.runs++;
    project.bytes += files.removedBytes;
    projects.set(root, project);
    if (apply) getLog().info({ runId: run.id, bytes: files.removedBytes }, 'run_files.retired');
  }
  report.projects = [...projects].map(([root, project]) => ({ root, ...project }));
  logReport(report);
  return report;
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
