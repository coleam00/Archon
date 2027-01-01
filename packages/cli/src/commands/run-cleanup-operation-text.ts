/**
 * How the run cleanup operations (`workflow cleanup [--days <n>]`, `--orphans`, `--retention`)
 * read as CLI text: what each lists, or with `--yes` removed, and what a removal that stopped
 * part way left. The commands themselves are the operator table's (`./operator-operations`).
 */
import type {
  DeleteOldResult,
  RemoveOrphanFilesResult,
  runCleanupOperationEntries,
} from '@archon/core/operations/run-cleanup-operations';
import type {
  EventRemoval,
  RetentionKeptReason,
  RetentionReport,
  RetentionUnlocatedReason,
} from '@archon/core/services/cleanup/reports';
import { ORPHAN_MIN_AGE_MS, type RunFilesReport } from '@archon/core/services/cleanup/run-files';
import type { OperationText } from './operator-operations';
import { OPERATION_EXITS } from '../utils/exit-codes';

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

export const KEPT_REASONS: Record<RetentionKeptReason, string> = {
  not_ended: 'it has not ended',
  run_hold:
    'a run hold keeps it, since its host commands were not confirmed stopped (archon hold list)',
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

const NOTHING_REMOVED = 'Nothing was removed. Run again with --yes to remove them.';

const EVENTS_KEPT = 'The file store keeps every event: its run logs are append-only.';

/** ` and N shared workflow source entries`, or nothing when the removal removed none. */
function sourceEntriesRemoved(report: RunFilesReport): string {
  const count = report.removedSourceEntries;
  if (count === 0) return '';
  return ` and ${String(count)} shared workflow source ${count === 1 ? 'entry' : 'entries'}`;
}

function pathLines(heading: string, failed: readonly { path: string; error: string }[]): string[] {
  if (failed.length === 0) return [];
  return [heading, ...failed.map(({ path, error }) => `  ${path}: ${error}`)];
}

/** The runs a delete found no storage location for. */
function unlocatedLines(files: RunFilesReport): string[] {
  if (files.unlocated.length === 0) return [];
  return [
    `${String(files.unlocated.length)} deleted run(s) had no storage location to remove files from. ` +
      '`archon workflow cleanup --orphans` lists what they left.',
  ];
}

// ---------------------------------------------------------------------------
// runDeleteOld
// ---------------------------------------------------------------------------

function deletedLines(days: number, runs: readonly unknown[], files: RunFilesReport): string[] {
  if (runs.length === 0) return [`No workflow runs older than ${String(days)} days to clean up.`];
  return [
    `Deleted ${String(runs.length)} workflow run(s) older than ${String(days)} days and removed ${formatBytes(files.removedBytes)} of their files${sourceEntriesRemoved(files)}.`,
    ...unlocatedLines(files),
  ];
}

function deletedEventsLine(events: EventRemoval, applied: boolean): string {
  if ('kept' in events) return EVENTS_KEPT;
  return `${applied ? 'Removed' : 'Would remove'} ${String(events.removed)} event row(s) of deleted runs, with those that earlier cleanups left.`;
}

function deleteOldText(result: DeleteOldResult): string {
  const { days, runs, events, stateRevisions } = result;
  const eventRows = 'removed' in events ? events.removed : 0;
  if (result.applied)
    return [
      ...deletedLines(days, runs, result.files),
      deletedEventsLine(result.events, true),
      `Pruned ${String(stateRevisions)} state revision(s) older than ${String(days)} days.`,
    ].join('\n');
  const listed =
    runs.length === 0
      ? [`No workflow runs older than ${String(days)} days to clean up.`]
      : [
          ...runs.map(run => `  ${run.id}`),
          `Would delete ${String(runs.length)} workflow run(s) older than ${String(days)} days, with their files.`,
        ];
  return [
    ...listed,
    deletedEventsLine(events, false),
    `Would prune ${String(stateRevisions)} state revision(s) older than ${String(days)} days.`,
    ...(runs.length + eventRows + stateRevisions > 0 ? [NOTHING_REMOVED] : []),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// runRemoveOrphanFiles
// ---------------------------------------------------------------------------

/** What the orphan scan found, and whether the paths may include an unopened database's. */
function orphanScanLines({
  openedStore,
  scan,
}: Omit<RemoveOrphanFilesResult, 'applied'>): string[] {
  const lines = [
    ...scan.linked.map(
      ({ path, linksTo }) =>
        `Skipped ${path}: it links to ${linksTo}, and Archon never follows or removes it.`
    ),
    ...pathLines(
      `Could not check ${String(scan.failed.length)} path(s); nothing is listed or removed for them:`,
      scan.failed
    ),
  ];
  const { deferred, orphans } = scan;
  if (deferred.paths.length > 0 && deferred.readyAt !== null)
    lines.push(
      `Left ${String(deferred.paths.length)} path(s) of runs with no row for now: each changed in the last ${String(ORPHAN_MIN_AGE_MS / 3_600_000)} hours and may belong to a run being created. Run again after ${deferred.readyAt} to list them.`
    );
  if (orphans.length === 0) {
    if (deferred.paths.length === 0 && scan.failed.length === 0)
      lines.push('No files of deleted runs found.');
    return lines;
  }
  for (const { path, bytes } of orphans) lines.push(`${formatBytes(bytes)}\t${path}`);
  const total = orphans.reduce((sum, orphan) => sum + orphan.bytes, 0);
  lines.push(
    `Found ${String(orphans.length)} path(s), ${formatBytes(total)}, of runs this store has no row for, or of shared workflow source no kept run uses.`
  );
  // A PostgreSQL database leaves nothing in ARCHON_HOME to detect, so a shell without
  // DATABASE_URL lists its runs' files here. Say so before anything is removed.
  if (openedStore !== 'postgresql')
    lines.push(
      `This command opened the ${openedStore === 'files' ? 'file store' : 'SQLite database'} and cannot check a PostgreSQL database it did not open. ` +
        'If runs of this home live in one, these paths may include their files: run this command with that DATABASE_URL set.'
    );
  return lines;
}

function removedLine(removed: RunFilesReport): string {
  return `Removed ${formatBytes(removed.removedBytes)}${sourceEntriesRemoved(removed)}.`;
}

function removeOrphanFilesText(result: RemoveOrphanFilesResult): string {
  const lines = orphanScanLines(result);
  if (result.applied) lines.push(removedLine(result.removed));
  else if (result.scan.orphans.length > 0) lines.push(NOTHING_REMOVED);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// runRetireFiles
// ---------------------------------------------------------------------------

function eventsLine(events: EventRemoval, applied: boolean, days: number): string {
  if ('kept' in events) return EVENTS_KEPT;
  return `${applied ? 'Removed' : 'Would remove'} ${String(events.removed)} streamed provider event row(s) of runs that ended more than ${String(days)} days ago; their other events stay.`;
}

function retentionLines(report: RetentionReport): string[] {
  const { applied, days } = report;
  const lines = report.projects.map(
    ({ root, runs, bytes }) => `${root}: ${String(runs)} run(s), ${formatBytes(bytes)}`
  );
  const runs = report.projects.reduce((sum, project) => sum + project.runs, 0);
  const bytes = report.projects.reduce((sum, project) => sum + project.bytes, 0);
  // A project is listed for every run removal reached, so a removal that failed part way
  // still shows the bytes that went; `runs` counts only the runs cleared whole.
  lines.push(
    report.projects.length === 0
      ? `No runs that ended more than ${String(days)} days ago have files to remove.`
      : `${applied ? 'Freed' : 'Would free'} ${formatBytes(bytes)} from runs that ended more than ${String(days)} days ago; ${String(runs)} run(s) ${applied ? 'had' : 'would have'} all their files removed. Their rows stay.`,
    eventsLine(report.events, applied, days),
    ...report.kept.map(
      ({ runId, reason, detail }) =>
        `Kept ${runId}: ${KEPT_REASONS[reason]}${detail ? ` (${detail})` : ''}.`
    ),
    ...report.unlocated.map(({ runId, reason }) => `Left ${runId}: ${UNLOCATED_REASONS[reason]}.`),
    ...pathLines(
      `Could not check or remove ${String(report.failed.length)} path(s):`,
      report.failed
    )
  );
  return lines;
}

function retireFilesText(report: RetentionReport): string {
  const lines = retentionLines(report);
  const events = 'removed' in report.events ? report.events.removed : 0;
  if (!report.applied && report.failed.length === 0 && report.projects.length + events > 0)
    lines.push(NOTHING_REMOVED);
  return lines.join('\n');
}

type RunCleanupEntries = typeof runCleanupOperationEntries;

export const RUN_CLEANUP_OPERATION_TEXT: {
  [Name in keyof RunCleanupEntries]: OperationText<RunCleanupEntries[Name], Name>;
} = {
  runDeleteOld: {
    text: async result => deleteOldText(result),
    refusal: refusal => {
      if (refusal.code !== 'removal_incomplete') return `Error: ${refusal.message}`;
      const { days, runs, files, events } = refusal.result;
      return [
        ...deletedLines(days, runs, files),
        deletedEventsLine(events, true),
        ...pathLines(`Could not remove ${String(files.failed.length)} path(s):`, files.failed),
        `Error: ${refusal.message}`,
      ].join('\n');
    },
  },
  runRemoveOrphanFiles: {
    text: async result => removeOrphanFilesText(result),
    refusal: refusal => {
      if (refusal.code !== 'removal_incomplete') return `Error: ${refusal.message}`;
      const { removed } = refusal.result;
      return [
        ...orphanScanLines(refusal.result),
        removedLine(removed),
        ...pathLines(`Could not remove ${String(removed.failed.length)} path(s):`, removed.failed),
        `Error: ${refusal.message}`,
      ].join('\n');
    },
    // A path the scan could not check was neither listed nor removed.
    exitCode: result =>
      result.scan.failed.length > 0 ? OPERATION_EXITS.runRemoveOrphanFiles.unchecked.code : 0,
  },
  runRetireFiles: {
    text: async report => retireFilesText(report),
    refusal: refusal =>
      refusal.code === 'removal_incomplete'
        ? [...retentionLines(refusal.result), `Error: ${refusal.message}`].join('\n')
        : `Error: ${refusal.message}`,
    // A dry run that could not check a path counts nothing for it.
    exitCode: report =>
      report.failed.length > 0 ? OPERATION_EXITS.runRetireFiles.unchecked.code : 0,
  },
};
