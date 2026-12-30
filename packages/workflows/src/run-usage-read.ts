import { createLogger } from '@archon/paths';
import { childrenOfNodes } from './dag/child-usage';
import { foldUsageHistory, unsettledChildNodes, type DagUsageFold } from './dag-usage-fold';
import { DEFERRED_NODE_USAGE_EVENT_TYPE } from './node-record-serialization';
import { aggregateUsageReports, notStartedUsageReport } from './item-usage-sum';
import {
  collectRunUsageEvidence,
  toRunUsageReport,
  unknownRunUsageEvidence,
  unknownRunUsageReport,
  usageReading,
  type ChildUsageReport,
  type UnsettledChildReport,
  type UsageEvidence,
  type UsageReading,
} from './run-usage-report';
import {
  USAGE_METRICS,
  type RunUsageReport,
  type UsageLimitation,
} from './schemas/run-usage-report';
import { readRunStopReason } from './schemas/run-metadata';
import type { WorkflowRun } from './schemas/workflow-run';
import { NODE_STATE_EVENT_TYPES, type DagUsageEventRow, type IWorkflowStore } from './store';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  return (cachedLog ??= createLogger('workflow.run-usage-read'));
}

export const USAGE_REPORT_EVENT_TYPES = [
  ...NODE_STATE_EVENT_TYPES,
  DEFERRED_NODE_USAGE_EVENT_TYPE,
] as const;
export type RunUsageReadStore = Pick<
  IWorkflowStore,
  'findChildRuns' | 'getWorkflowRunsByIds' | 'listUsageHistories'
>;

interface UsageHistory {
  fold: DagUsageFold;
  limitations: UsageLimitation[];
}

/** One run in one reading. A child of an unsettled node has its row and its node's path. */
interface RunToRead {
  id: string;
  reading: UsageReading;
  path?: string;
  run?: WorkflowRun;
}

/** The children of a live run's unsettled nodes, by run id, each with its node's path. */
interface UnsettledChildren {
  children: Map<string, { run: WorkflowRun; path: string }>;
  limitations: UsageLimitation[];
}

/** What one read loaded, by run id. Evidence is built from it, once per reading of a run. */
interface LoadedUsage {
  runs: Map<string, WorkflowRun>;
  /** A run without an entry here is one whose history could not be read. */
  histories: Map<string, UsageHistory>;
  /** An entry for each run read `so_far` that has an unsettled `workflow:` node. */
  unsettled: Map<string, UnsettledChildren>;
  /** How a root, and a child of an unsettled node, is read. */
  readingOf: ReadingRule;
}

type ReadingRule = (run: WorkflowRun) => UsageReading;

/**
 * What a warning may carry about a store read that failed. A database error's message can quote
 * a stored value, so only its name is logged.
 */
function storeReadFailure(error: unknown): Record<string, unknown> {
  return { errorName: error instanceof Error ? error.name : typeof error };
}

/** A read keeps each run's evidence, so a parent folds its children in before any report exists. */
type EvidenceReport = { evidence: UsageEvidence };

function readHistory(runId: string, events: readonly DagUsageEventRow[]): UsageHistory {
  const fold = foldUsageHistory(events, runId);
  const limitations = fold.unreadable.map(({ path }) => ({
    runId,
    ...(path === undefined ? {} : { path }),
    reason: 'record_unreadable' as const,
  }));
  return { fold, limitations };
}

async function loadHistories(
  store: RunUsageReadStore,
  runs: readonly WorkflowRun[],
  loaded: LoadedUsage
): Promise<void> {
  if (runs.length === 0) return;
  for (const run of runs) loaded.runs.set(run.id, run);
  // The read returns row data as stored, so one unreadable row is the fold's to name, never a
  // reason the read fails. A failure here is the store's, and leaves every run in it unknown.
  let events: Map<string, DagUsageEventRow[]>;
  try {
    events = await store.listUsageHistories(
      runs.map(run => run.id),
      USAGE_REPORT_EVENT_TYPES
    );
  } catch (error) {
    getLog().warn(
      { ...storeReadFailure(error), workflowRunIds: runs.map(run => run.id) },
      'run_usage.history_unavailable'
    );
    return;
  }
  for (const run of runs)
    loaded.histories.set(run.id, readHistory(run.id, events.get(run.id) ?? []));
}

/** The runs with these ids. An id whose row is missing or does not read is left out. */
export async function readRuns(
  store: RunUsageReadStore,
  runIds: readonly string[]
): Promise<WorkflowRun[]> {
  if (runIds.length === 0) return [];
  try {
    return await store.getWorkflowRunsByIds(runIds);
  } catch (error) {
    getLog().warn({ ...storeReadFailure(error), runIds }, 'run_usage.run_lookup_batch_unavailable');
  }
  // One malformed row rejects the combined lookup. Read each run on its
  // own so a readable one keeps its usage and only the bad row is
  // reported as unavailable.
  const runs: WorkflowRun[] = [];
  for (const id of runIds) {
    try {
      const rows = await store.getWorkflowRunsByIds([id]);
      runs.push(...rows.filter(row => row.id === id));
    } catch (runError) {
      getLog().warn(
        { ...storeReadFailure(runError), runId: id },
        'run_usage.run_lookup_unavailable'
      );
    }
  }
  return runs;
}

function evidenceKey({ id, reading }: RunToRead): string {
  return `${reading}:${id}`;
}

/**
 * Finds the children of a live run's unsettled nodes, which its rows may not name yet. Called
 * after those rows are read, so a child that settles in between is counted, not missed.
 */
async function findUnsettledChildren(
  store: RunUsageReadStore,
  runId: string,
  nodes: ReadonlySet<string>
): Promise<UnsettledChildren> {
  try {
    const found = childrenOfNodes(await store.findChildRuns(runId), nodes);
    return { children: new Map(found.map(child => [child.run.id, child])), limitations: [] };
  } catch (error) {
    getLog().warn(
      { ...storeReadFailure(error), workflowRunId: runId },
      'run_usage.child_list_unavailable'
    );
    const reason = 'child_unavailable' as const;
    return { children: new Map(), limitations: [...nodes].map(path => ({ runId, path, reason })) };
  }
}

/** The children one run's evidence is built from, each with how it is read. */
async function childrenToRead(
  store: RunUsageReadStore,
  { id, reading }: RunToRead,
  loaded: LoadedUsage
): Promise<RunToRead[]> {
  const fold = loaded.histories.get(id)?.fold;
  if (fold === undefined) return [];
  const nodes = unsettledChildNodes(fold);
  if (reading === 'so_far' && nodes.size > 0)
    loaded.unsettled.set(id, await findUnsettledChildren(store, id, nodes));
  return childReadings(id, reading, fold, loaded);
}

/**
 * How each child of a run is read. Only a child of an unsettled node is read `so_far`, and
 * only below a run that is itself read so: an ended run counted what a child had stored, so a
 * child resumed on its own later does not change its parent's report.
 */
function childReadings(
  runId: string,
  reading: UsageReading,
  fold: DagUsageFold,
  loaded: LoadedUsage
): RunToRead[] {
  const unsettled = reading === 'so_far' ? loaded.unsettled.get(runId)?.children : undefined;
  return [
    ...[...(unsettled ?? [])].map(([id, { run, path }]) => ({
      id,
      reading: loaded.readingOf(loaded.runs.get(id) ?? run),
      path,
      run,
    })),
    ...[...fold.reportedChildUsage.keys()]
      .filter(id => !unsettled?.has(id))
      .map(id => ({ id, reading: 'stored' as const })),
  ];
}

/** Loads the runs below `roots`, one level of the run tree at a time. */
async function loadChildren(
  store: RunUsageReadStore,
  roots: readonly WorkflowRun[],
  loaded: LoadedUsage
): Promise<void> {
  const seen = new Set<string>();
  let level: RunToRead[] = roots.map(run => ({ id: run.id, reading: loaded.readingOf(run) }));
  while (level.length > 0) {
    const children = new Map<string, RunToRead>();
    for (const parent of level) {
      seen.add(evidenceKey(parent));
      for (const child of await childrenToRead(store, parent, loaded))
        children.set(evidenceKey(child), child);
    }
    level = [...children.values()].filter(child => !seen.has(evidenceKey(child)));
    // One run can be in the level in both readings; its row and history are read once.
    const unloaded = new Map(
      level.filter(({ id }) => !loaded.runs.has(id)).map(({ id, run }) => [id, run])
    );
    const found = [...unloaded.values()].filter(run => run !== undefined);
    const named = [...unloaded].flatMap(([id, run]) => (run === undefined ? [id] : []));
    await loadHistories(store, [...found, ...(await readRuns(store, named))], loaded);
  }
}

interface ResolvedEvidence {
  result: EvidenceReport | ChildUsageReport;
  cycleCut: boolean;
}

/** The evidence of each child of a run (`childReadings`), by child run id. */
function resolveChildren(
  { id: runId, reading }: RunToRead,
  fold: DagUsageFold,
  loaded: LoadedUsage,
  cache: Map<string, UsageEvidence>,
  ancestors: ReadonlySet<string>
): {
  children: Map<string, ChildUsageReport>;
  unsettledChildren: Map<string, UnsettledChildReport>;
  cycleCut: boolean;
} {
  const children = new Map<string, ChildUsageReport>();
  const unsettledChildren = new Map<string, UnsettledChildReport>();
  let cycleCut = false;
  for (const child of childReadings(runId, reading, fold, loaded)) {
    const resolved = resolveEvidence(child, loaded, cache, ancestors);
    if (child.path === undefined) children.set(child.id, resolved.result);
    else unsettledChildren.set(child.id, { ...resolved.result, path: child.path });
    cycleCut ||= resolved.cycleCut;
  }
  return { children, unsettledChildren, cycleCut };
}

function resolveEvidence(
  { id: runId, reading }: RunToRead,
  loaded: LoadedUsage,
  cache: Map<string, UsageEvidence>,
  ancestors: ReadonlySet<string>
): ResolvedEvidence {
  if (ancestors.has(runId)) return { result: { reason: 'child_cycle' }, cycleCut: true };
  const key = evidenceKey({ id: runId, reading });
  const cached = cache.get(key);
  if (cached !== undefined) return { result: { evidence: cached }, cycleCut: false };
  const run = loaded.runs.get(runId);
  if (run === undefined) return { result: { reason: 'child_unavailable' }, cycleCut: false };
  const history = loaded.histories.get(runId);
  if (history === undefined)
    return {
      result: { evidence: unknownRunUsageEvidence(run, 'history_unavailable', reading) },
      cycleCut: false,
    };
  const { children, unsettledChildren, cycleCut } = resolveChildren(
    { id: runId, reading },
    history.fold,
    loaded,
    cache,
    new Set([...ancestors, runId])
  );
  const unsettled = reading === 'so_far' ? loaded.unsettled.get(runId) : undefined;
  const evidence = collectRunUsageEvidence(run, history.fold, {
    reading,
    children,
    unsettledChildren,
    limitations: [...history.limitations, ...(unsettled?.limitations ?? [])],
  });
  // A cycle cut depends on the ancestor set. Caching it would make a later root
  // in the same request reuse evidence that was collected for a different cut.
  if (!cycleCut) cache.set(key, evidence);
  return { result: { evidence }, cycleCut };
}

export async function readRunUsageReport(
  store: RunUsageReadStore,
  run: WorkflowRun
): Promise<RunUsageReport> {
  const reports = await readRunUsageReports(store, [run]);
  return reports.get(run.id) ?? unknownRunUsageReport(run, 'history_unavailable');
}

export async function readRunUsageReports(
  store: RunUsageReadStore,
  roots: readonly WorkflowRun[]
): Promise<Map<string, RunUsageReport>> {
  const read = await readRunEvidence(store, roots, usageReading);
  return new Map([...read].map(([id, { evidence }]) => [id, toRunUsageReport(evidence)]));
}

export interface RunEvidence {
  evidence: UsageEvidence;
  /** Absent when the run's history could not be read. */
  fold?: DagUsageFold;
  /** The children of its unsettled nodes, by run id; absent when they could not be listed. */
  unsettledChildren?: ReadonlyMap<string, UnsettledChildReport>;
}

/** The evidence of each root, read as `readingOf` says, with what it was collected from. */
export async function readRunEvidence(
  store: RunUsageReadStore,
  roots: readonly WorkflowRun[],
  readingOf: ReadingRule
): Promise<Map<string, RunEvidence>> {
  const loaded: LoadedUsage = {
    runs: new Map(),
    histories: new Map(),
    unsettled: new Map(),
    readingOf,
  };
  await loadHistories(store, roots, loaded);
  await loadChildren(store, roots, loaded);
  const cache = new Map<string, UsageEvidence>();
  const read = new Map<string, RunEvidence>();
  for (const root of roots) {
    const toRead: RunToRead = { id: root.id, reading: readingOf(root) };
    const { result } = resolveEvidence(toRead, loaded, cache, new Set());
    const evidence =
      'evidence' in result
        ? result.evidence
        : unknownRunUsageEvidence(root, 'history_unavailable', toRead.reading);
    const fold = loaded.histories.get(root.id)?.fold;
    const unlisted = (loaded.unsettled.get(root.id)?.limitations.length ?? 0) > 0;
    const unsettledChildren =
      fold === undefined || unlisted
        ? undefined
        : resolveChildren(toRead, fold, loaded, cache, new Set([root.id])).unsettledChildren;
    read.set(root.id, { evidence, fold, unsettledChildren });
  }
  return read;
}

/**
 * Whether a run's start never executed, so no AI node ran and no metric applies to it. Only a
 * row that has not begun, one cancelled before it ran (a start refused for the item), or one
 * that failed at launch (a trigger start whose checkout another run holds) can be one, and the
 * reader proves it from a history that read and holds nothing: no total, no recorded node, and
 * no gap but the absent history and the total never recorded, or not final yet. A record the
 * read could not decode, or a figure the row did record, keeps the run's own report.
 */
function neverStarted(run: WorkflowRun, report: RunUsageReport): boolean {
  const failedAtLaunch =
    run.status === 'failed' && readRunStopReason(run.metadata)?.reason === 'launch_failed';
  if (run.status !== 'pending' && run.status !== 'cancelled' && !failedAtLaunch) return false;
  if (Object.values(report.totals).some(amount => amount !== null)) return false;
  return USAGE_METRICS.every(metric => {
    const coverage = report.coverage[metric];
    return (
      coverage.recordedNodes === 0 &&
      coverage.gaps.some(gap => gap.reason === 'history_absent') &&
      coverage.gaps.every(
        gap =>
          gap.reason === 'history_absent' ||
          gap.reason === 'total_unavailable' ||
          gap.reason === 'run_not_ended'
      )
    );
  });
}

/**
 * The usage of an item's own runs: one report per run, built once from the run histories,
 * and their sum. An own run the item read could not load reports itself as unavailable, so
 * the sum stays unknown for what it would have contributed instead of reading as zero.
 */
export async function readItemUsage(
  store: RunUsageReadStore,
  runs: readonly WorkflowRun[],
  missingRunIds: readonly string[]
): Promise<{ reports: RunUsageReport[]; aggregate: RunUsageReport }> {
  const read = await readRunUsageReports(store, runs);
  const reports = runs.map(run => {
    const resolved = read.get(run.id) ?? unknownRunUsageReport(run, 'history_unavailable');
    return neverStarted(run, resolved) ? notStartedUsageReport() : resolved;
  });
  const aggregate = aggregateUsageReports(reports, { missingRunIds });
  return { reports, aggregate };
}
