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
import {
  checkRemovable,
  locateRunFiles,
  removeRunPaths,
  runPathsOutsideWorkspace,
  sourceEntriesFreedBy,
  sweepSourceStores,
} from './run-files';
import type { RemovePath, RunFileKind, RunPath } from './run-files';

/**
 * Why a pass left a run's files: a store guard, a path of it that is a link the pass does
 * not follow (`containment`), or a database other Archon homes may share
 * (`runRetentionPass` decides that once per pass, and on such a database it replaces a
 * store guard's reason).
 */
export type RetentionKeptReason = RunFilesKeptReason | 'outside_workspace' | 'shared_database';

/**
 * Why a pass could not find an eligible run's files: no storage root can be built for it
 * (no trusted root, or an id that is not a run id).
 */
export type RetentionUnlocatedReason = 'no_storage_root';

export interface RetentionReport {
  days: number;
  /**
   * False for a dry run: the bytes are what the pass would free, and nothing was removed. A
   * dry run checks each path can be removed, so a path removal would refuse is in `failed`
   * and its bytes are not counted.
   */
  applied: boolean;
  /**
   * Per project storage root, the runs whose files were (or would be) all removed, and the
   * bytes removed, counting those of a run whose removal failed part way. `byKind` splits
   * `bytes` by the kind of run file; the shared source store entries a pass frees are
   * `source`.
   */
  projects: {
    root: string;
    runs: number;
    bytes: number;
    byKind: Record<RunFileKind, number>;
    /**
     * In a dry run, the shared source store entries the sweep of this project would free.
     * An applied pass lists none: its sweep renames each entry aside before removing it.
     */
    sourceEntries: string[];
  }[];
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

/**
 * Where an eligible run's files are, when all of them can be removed. Whether the run is
 * this install's at all is decided once per pass, by the database kind (`runRetentionPass`).
 * A run whose project lookup or containment check fails goes in the report and is not
 * claimed, so the next pass tries it again. A run with a path that is not where its name
 * says (a run directory linked elsewhere, or a link of the run's that is not the engine's
 * own, such as a frozen-source link out of the workspace) keeps all its files, the link
 * included, and stays resumable, rather than losing some of them.
 */
async function removableRoot(
  run: DeletedWorkflowRun,
  store: RetentionStore,
  report: RetentionReport
): Promise<{ root: string; paths: RunPath[] } | undefined> {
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
  for (const { path } of location.paths) {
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
  // On PostgreSQL several Archon homes may share the database, and nothing records which
  // home ran a run, so no run is provably this install's: keep every one. A run a guard also
  // holds is reported as shared_database too, since its files stay after the guard clears.
  // A SQLite database and the file store live in this home, so every run in them is this
  // install's. A home-owner record that lets PostgreSQL installs retire their own runs is a
  // later item. Loaded here so a file-store wake does not load the database adapters.
  const shared = (await import('../../db/connection')).getDatabaseType() === 'postgresql';
  const report: RetentionReport = {
    days,
    applied: apply,
    projects: [],
    // The listing puts each run in `eligible` or `kept`, never both.
    kept: shared
      ? [...kept.map(({ run }) => run), ...eligible].map(run => ({
          runId: run.id,
          reason: 'shared_database' as const,
        }))
      : kept.map(({ run, reason }) => ({ runId: run.id, reason })),
    failed: [],
    unlocated: [],
    events: { removed: 0 },
  };
  report.events = await compactRunEvents(store, report);
  if (shared) {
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

type Removable = { run: DeletedWorkflowRun; root: string; paths: RunPath[] };

/**
 * Remove (in a dry run, measure) each run's paths one run at a time, then what each
 * project's shared source store frees; adds failures to `report` and returns the totals.
 */
async function removeFiles(
  removable: readonly Removable[],
  report: RetentionReport,
  remove: RemovePath | undefined
): Promise<RetentionReport['projects']> {
  const projects = new Map<string, Omit<RetentionReport['projects'][number], 'root'>>();
  // Per project, the source links that went (or would go): only those stop naming an entry.
  const unlinked = new Map<string, Set<string>>();
  for (const { run, root, paths } of removable) {
    const project = projects.get(root) ?? {
      runs: 0,
      bytes: 0,
      byKind: { artifacts: 0, logs: 0, source: 0 },
      sourceEntries: [],
    };
    projects.set(root, project);
    let runBytes = 0;
    let runFailed = false;
    for (const { kind, path } of paths) {
      const files = await removeRunPaths([path], report.applied ? remove : checkRemovable);
      report.failed.push(...files.failed.map(failure => ({ runId: run.id, ...failure })));
      project.byKind[kind] += files.removedBytes;
      runBytes += files.removedBytes;
      if (files.failed.length > 0) runFailed = true;
      else if (kind === 'source') unlinked.set(root, (unlinked.get(root) ?? new Set()).add(path));
    }
    project.bytes += runBytes;
    // A run counts only when every one of its paths went (or would go).
    if (!runFailed) project.runs++;
    if (report.applied && !runFailed)
      getLog().info({ runId: run.id, bytes: runBytes }, 'run_files.retired');
  }
  for (const [root, project] of projects) {
    const freed = await storeBytes(root, unlinked.get(root) ?? new Set(), report, remove);
    project.bytes += freed.bytes;
    project.byKind.source += freed.bytes;
    project.sourceEntries = freed.entries;
  }
  return [...projects].map(([root, project]) => ({ root, ...project }));
}

/**
 * A run's frozen source path links into its project's shared source store, so removing it
 * frees the store entry only when no other run links to that entry. Applied, the project's
 * store is swept once. A dry run must not sweep, because withdrawal moves entries even with
 * a no-op remove; it measures what the sweep would free once the links in `leaving` are
 * gone, counting only the entries removal would not refuse. A link whose removal was (or
 * would be) refused still names its entry, so it is not in `leaving`. Returns the bytes and
 * the entries freed.
 */
async function storeBytes(
  root: string,
  leaving: ReadonlySet<string>,
  report: RetentionReport,
  remove: RemovePath | undefined
): Promise<{ bytes: number; entries: string[] }> {
  const freed = { bytes: 0, entries: [] as string[] };
  if (report.applied) {
    const swept = await sweepSourceStores([root], remove);
    report.failed.push(...swept.failed);
    freed.bytes = swept.removedBytes;
    return freed;
  }
  let found;
  try {
    found = await sourceEntriesFreedBy(root, leaving);
  } catch (error) {
    report.failed.push({ path: root, error: `source store not measured: ${describeError(error)}` });
    return freed;
  }
  if (found === 'missing') return freed;
  if ('linksTo' in found) {
    report.failed.push({
      path: root,
      error: `source store not swept: it is ${found.linksTo}, outside the project workspace`,
    });
    return freed;
  }
  for (const { path, bytes } of found.entries) {
    try {
      await checkRemovable(path);
    } catch (error) {
      // An entry gone since the listing frees nothing and fails nothing.
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
        report.failed.push({ path, error: describeError(error) });
      continue;
    }
    freed.bytes += bytes;
    freed.entries.push(path);
  }
  return freed;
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
