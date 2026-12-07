/**
 * `archon workflow cleanup`: delete old runs with their files, remove the files of runs
 * deleted before cleanup removed files (`--orphans`), or remove the files of ended runs past
 * `retention.days` while keeping their rows (`--retention`).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { IWorkflowStore } from '@archon/workflows/store';
import {
  ORPHAN_MIN_AGE_MS,
  findOrphanRunFiles,
  removeOrphanRunFiles,
  removeRunFiles,
  type OrphanRunFiles,
  type RunFilesReport,
} from '@archon/core/services/cleanup/run-files';
import { loadRetentionDays } from '@archon/core/config/retention-config';
import { loadOpenedStoreKind } from '@archon/core/config/store-selection';
import {
  runRetentionPass,
  type RetentionKeptReason,
  type RetentionReport,
  type RetentionUnlocatedReason,
} from '@archon/core/services/cleanup/run-retention';
import { getArchonConfigPath, getFileStoreRoot } from '@archon/paths/archon-paths';
import type { ArchonStoreKind } from '@archon/paths';
import { getLog } from './workflow-shared';

/**
 * The retry hint after a failed removal. `--orphans` waits until a path is
 * `ORPHAN_MIN_AGE_MS` past its last change, and a removal that failed part way has just
 * changed it, so the hint names that wait.
 */
function orphansRetry(now: number): string {
  const hours = String(ORPHAN_MIN_AGE_MS / 3_600_000);
  return (
    `Once the cause is fixed, \`archon workflow cleanup --orphans --yes\` removes them. It waits until a path is ${hours} hours past its last change, so paths this command touched may be listed only after ${new Date(now + ORPHAN_MIN_AGE_MS).toISOString()}. ` +
    'A path whose directory is outside the project workspace is never removed by Archon.'
  );
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${String(bytes)} B` : `${value.toFixed(1)} ${units[unit] ?? ''}`;
}

/** ` and N shared workflow source entries`, or nothing when the sweep removed none. */
function sourceEntriesRemoved(report: RunFilesReport): string {
  const count = report.removedSourceEntries;
  if (count === 0) return '';
  return ` and ${String(count)} shared workflow source ${count === 1 ? 'entry' : 'entries'}`;
}

/** Print what removal left on disk to stderr; true when a path could not be removed. */
function reportLeftovers(report: RunFilesReport): boolean {
  if (report.unlocated.length > 0)
    console.log(
      `${String(report.unlocated.length)} deleted run(s) had no storage location to remove files from. ` +
        '`archon workflow cleanup --orphans` lists what they left.'
    );
  if (report.failed.length === 0) return false;
  console.error(`Could not remove ${String(report.failed.length)} path(s):`);
  for (const { path, error } of report.failed) console.error(`  ${path}: ${error}`);
  console.error(orphansRetry(Date.now()));
  return true;
}

/**
 * Delete terminal workflow runs older than the given number of days, then their artifacts,
 * logs and frozen workflow sources. Exits 1 when a path could not be removed; the rows stay
 * deleted.
 */
export async function workflowCleanupCommand(
  host: {
    deps: {
      store: Pick<IWorkflowStore, 'deleteOldWorkflowRuns' | 'pruneStateRevisions' | 'getCodebase'>;
    };
  },
  days: number
): Promise<number> {
  let deleted: number | undefined;
  let failed = false;
  try {
    const { runs } = await host.deps.store.deleteOldWorkflowRuns(days);
    deleted = runs.length;
    if (runs.length === 0) {
      console.log(`No workflow runs older than ${days} days to clean up.`);
    } else {
      const files = await removeRunFiles(runs, host.deps.store);
      console.log(
        `Deleted ${String(runs.length)} workflow run(s) older than ${days} days and removed ${formatBytes(files.removedBytes)} of their files${sourceEntriesRemoved(files)}.`
      );
      failed = reportLeftovers(files);
    }
    const { count: revisions } = await host.deps.store.pruneStateRevisions(days);
    console.log(`Pruned ${revisions} state revision(s) older than ${days} days.`);
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, days, deleted }, 'cli.workflow_cleanup_failed');
    if (deleted !== undefined)
      throw new Error(
        `Deleted ${deleted} workflow run(s) older than ${days} days, but failed to prune state revisions: ${err.message}`,
        { cause: error }
      );
    throw new Error(`Failed to clean up workflow history: ${err.message}`, { cause: error });
  }
  return failed ? 1 : 0;
}

/**
 * Another store history on this ARCHON_HOME. Switching stores keeps the old one, and its
 * runs have no row in the open store, so their files would read as orphans here.
 */
async function otherStoreHistory(kind: ArchonStoreKind): Promise<string | undefined> {
  // Loaded here so a file-store install does not load the database adapters to list files.
  const { getSqliteDbPath } = await import('@archon/core/db/connection');
  const sqlitePath = getSqliteDbPath();
  const sqlite = existsSync(sqlitePath) ? `a SQLite database (${sqlitePath})` : '';
  const fileStorePath = join(getFileStoreRoot(), 'head.json');
  const files = existsSync(fileStorePath) ? `a file store (${getFileStoreRoot()})` : '';
  const others = kind === 'files' ? [sqlite] : kind === 'sqlite' ? [files] : [sqlite, files];
  return others.filter(Boolean).join(' and ') || undefined;
}

/**
 * Print the paths the orphan scan lists nowhere: links it never follows, and paths it could
 * not check. 1 when any could not be checked, so the command exits 1; else 0.
 */
function reportUnlisted(linked: OrphanRunFiles['linked'], failed: OrphanRunFiles['failed']): 0 | 1 {
  for (const { path, linksTo } of linked)
    console.log(`Skipped ${path}: it links to ${linksTo}, and Archon never follows or removes it.`);
  if (failed.length === 0) return 0;
  console.error(
    `Could not check ${String(failed.length)} path(s); nothing is listed or removed for them:`
  );
  for (const { path, error } of failed) console.error(`  ${path}: ${error}`);
  return 1;
}

/**
 * List run-id paths whose run has no row in the open store, with their sizes. With `yes`,
 * remove them, unless this ARCHON_HOME holds another store's history. Exits 1 when a path
 * could not be checked or removed.
 */
export async function workflowOrphanCleanupCommand(
  host: { deps: { store: Pick<IWorkflowStore, 'getWorkflowRun'> } },
  options: { yes: boolean; storeKind?: ArchonStoreKind }
): Promise<number> {
  const { orphans, linked, deferred, failed } = await findOrphanRunFiles(host.deps.store);
  const unchecked = reportUnlisted(linked, failed);
  if (deferred.paths.length > 0 && deferred.readyAt)
    console.log(
      `Left ${String(deferred.paths.length)} path(s) of runs with no row for now: each changed in the last ${String(ORPHAN_MIN_AGE_MS / 3_600_000)} hours and may belong to a run being created. Run again after ${deferred.readyAt.toISOString()} to list them.`
    );
  if (orphans.length === 0) {
    if (deferred.paths.length === 0 && unchecked === 0)
      console.log('No files of deleted runs found.');
    return unchecked;
  }
  for (const { path, bytes } of orphans) console.log(`${formatBytes(bytes)}\t${path}`);
  const total = orphans.reduce((sum, orphan) => sum + orphan.bytes, 0);
  console.log(
    `Found ${String(orphans.length)} path(s), ${formatBytes(total)}, of runs this store has no row for, or of shared workflow source no kept run uses.`
  );
  const kind = options.storeKind ?? (await loadOpenedStoreKind());
  // A PostgreSQL database leaves nothing in ARCHON_HOME to detect, so a shell without
  // DATABASE_URL lists its runs' files here. Say so before anything is removed.
  if (kind !== 'postgresql')
    console.log(
      `This command opened the ${kind === 'files' ? 'file store' : 'SQLite database'} and cannot check a PostgreSQL database it did not open. ` +
        'If runs of this home live in one, these paths may include their files: run this command with that DATABASE_URL set.'
    );
  if (!options.yes) {
    console.log('Nothing was removed. Run again with --yes to remove them.');
    return unchecked;
  }
  const other = await otherStoreHistory(kind);
  if (other) {
    console.error(
      `Refusing to remove: this ARCHON_HOME also holds ${other}. Its runs have no row in the ` +
        'store this command opened, so their files are in the list above. Removing those paths ' +
        'deletes the artifacts and logs of runs that history still holds, even after the ' +
        'history is moved out of ARCHON_HOME. Remove by hand only the paths you have checked.'
    );
    return 1;
  }
  const report = await removeOrphanRunFiles(orphans);
  console.log(`Removed ${formatBytes(report.removedBytes)}${sourceEntriesRemoved(report)}.`);
  return reportLeftovers(report) ? 1 : unchecked;
}

export const KEPT_REASONS: Record<RetentionKeptReason, string> = {
  not_ended: 'it has not ended',
  open_asks_or_waits: 'it left asks or waits open on its item',
  live_sub_run: 'a sub-run of it has not ended',
  live_continuation: 'a run that continues from it has not ended',
  outside_workspace:
    'one of its files or run directories is, or holds, a link outside its place in the project workspace, which Archon never follows or removes',
  shared_database:
    "this install uses a PostgreSQL database that other Archon homes may share, so retention removes no run's files on it",
};

export const UNLOCATED_REASONS: Record<RetentionUnlocatedReason, string> = {
  no_storage_root: 'no storage location can be built for it',
};

/**
 * Run retention on demand: list the ended runs past `retention.days` whose snapshot,
 * artifacts and log the pass removes, per project, and how many of their event rows it
 * removes, and with `yes` remove them. Their rows, and the events that carry results, asks
 * and audit records, stay. Exits 1 when a path or the events could not be removed.
 */
export async function workflowRetentionCommand(
  host: {
    deps: {
      store: Pick<
        IWorkflowStore,
        | 'listRunFilesRetention'
        | 'retireRunFiles'
        | 'countRunEventsPastRetention'
        | 'deleteRunEventsPastRetention'
        | 'getCodebase'
      >;
    };
  },
  options: { yes: boolean }
): Promise<number> {
  const days = await loadRetentionDays();
  if (days === false) {
    console.log(`Run-file retention is off (retention.days: false in ${getArchonConfigPath()}).`);
    return 0;
  }
  const report = await runRetentionPass(host.deps.store, { days, apply: options.yes });
  const verb = options.yes ? 'Freed' : 'Would free';
  for (const { root, runs, bytes } of report.projects)
    console.log(`${root}: ${String(runs)} run(s), ${formatBytes(bytes)}`);
  const runs = report.projects.reduce((sum, project) => sum + project.runs, 0);
  const bytes = report.projects.reduce((sum, project) => sum + project.bytes, 0);
  // A project is listed for every run removal reached, so a removal that failed part way
  // still shows the bytes that went; `runs` counts only the runs cleared whole.
  console.log(
    report.projects.length === 0
      ? `No runs that ended more than ${String(days)} days ago have files to remove.`
      : `${verb} ${formatBytes(bytes)} from runs that ended more than ${String(days)} days ago; ${String(runs)} run(s) ${options.yes ? 'had' : 'would have'} all their files removed. Their rows stay.`
  );
  console.log(eventsLine(report.events, options.yes, days));
  for (const { runId, reason, detail } of report.kept)
    console.log(`Kept ${runId}: ${KEPT_REASONS[reason]}${detail ? ` (${detail})` : ''}.`);
  for (const { runId, reason } of report.unlocated)
    console.log(`Left ${runId}: ${UNLOCATED_REASONS[reason]}.`);
  if (report.failed.length > 0) {
    console.error(`Could not check or remove ${String(report.failed.length)} path(s):`);
    for (const { path, error } of report.failed) console.error(`  ${path}: ${error}`);
    return 1;
  }
  if (!options.yes && report.projects.length + eventsToRemove(report.events) > 0)
    console.log('Nothing was removed. Run again with --yes to remove them.');
  return 0;
}

function eventsToRemove(events: RetentionReport['events']): number {
  return 'removed' in events ? events.removed : 0;
}

function eventsLine(events: RetentionReport['events'], yes: boolean, days: number): string {
  if ('kept' in events) return 'The file store keeps every event: its run logs are append-only.';
  return `${yes ? 'Removed' : 'Would remove'} ${String(events.removed)} streamed provider event row(s) of runs that ended more than ${String(days)} days ago; their other events stay.`;
}
