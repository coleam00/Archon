import { STORED_LOOP_KIND } from '@archon/paths/stored-loop-kind';
import { tellOperator } from '@archon/paths/operator-warning';
import { readFile } from 'node:fs/promises';
import { createLogger } from '@archon/paths';
import {
  countedUsage,
  foldUsageRow,
  newDagUsageFold,
  unsettledChildNodes,
  type DagUsageFold,
} from './dag-usage-fold';
import type { FanOutInstanceSnapshot } from './fan-out-identity';
import { loopBodyStepNamePrefix } from './graph-plan';
import {
  decodeEventData,
  nodeInvocationKey,
  warnUnreadableEventData,
  type NodeRowRead,
  type ReadNodeRecordEvent,
} from './node-record-reader';
import {
  DEFERRED_NODE_USAGE_EVENT_TYPE,
  isReplayEvent,
  type SerializedNodeData,
} from './node-record-serialization';
import type { NodeExecutionMetadata } from './schemas/node-execution';
import {
  RUN_BUDGET_WORK_UNIT_EVENT_TYPE,
  addAttemptSpend,
  emptyRunBudgetUsage,
  type RunBudgetUsage,
} from './run-budget';
import { foldRunNodeStates } from './terminal-record';
import {
  NODE_STATE_EVENT_TYPES,
  type NodeStateEventType,
  type DagResumeSnapshot,
  type DagUsageEventRow,
  type PersistedNodeOutput,
  type PriorFailedNode,
} from './store';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  return (cachedLog ??= createLogger('workflow.dag-resume-snapshot'));
}

export type DagResumeEvent = DagUsageEventRow;

function isFanOutItem(value: unknown): value is FanOutInstanceSnapshot['item'] {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return true;
  }
  if (Array.isArray(value)) return value.every(isFanOutItem);
  if (typeof value !== 'object') return false;
  return Object.values(value).every(isFanOutItem);
}

function isFanOutInputs(value: unknown): value is Record<string, FanOutInstanceSnapshot['item']> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every(isFanOutItem)
  );
}

function parseFanOutSnapshots(value: unknown): FanOutInstanceSnapshot[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const identities = new Set<string>();
  const snapshots: FanOutInstanceSnapshot[] = [];
  for (const [index, entry] of value.entries()) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !('ordinal' in entry) ||
      !('identity' in entry) ||
      !('item' in entry) ||
      !('inputs' in entry) ||
      entry.ordinal !== index ||
      typeof entry.identity !== 'string' ||
      entry.identity.length === 0 ||
      identities.has(entry.identity) ||
      !isFanOutItem(entry.item) ||
      !isFanOutInputs(entry.inputs)
    ) {
      return undefined;
    }
    identities.add(entry.identity);
    snapshots.push({
      ordinal: index,
      identity: entry.identity,
      item: entry.item,
      inputs: entry.inputs,
    });
  }
  return snapshots;
}

/** What one fold accumulates across a run's rows. */
interface ResumeFold extends DagUsageFold {
  readonly completedNodeOutputs: Map<string, PersistedNodeOutput>;
  readonly fanOutSnapshots: Map<string, readonly FanOutInstanceSnapshot[]>;
  readonly unfinishedInvocations: Map<string, NodeExecutionMetadata>;
  /** The completion a reusable output belongs to. A prior-success replay row carries no
   * execution facts of its own, so it inherits the completion it replays. */
  readonly completedExecutions: Map<string, NodeExecutionMetadata>;
  readonly budget: RunBudgetUsage;
  /** Started `agent` attempts with no terminal row yet: attempt id → path. */
  readonly openAgentAttempts: Map<string, string>;
  /** An attempt can carry a second terminal row (the dispatch catch re-finishes its start
   * record after an engine-side throw); the live ledger charged only the first. */
  readonly settledAgentAttempts: Set<string>;
}

/** The rows `foldDagResumeSnapshot` folds; a reader may ask the store for only these. */
export const DAG_RESUME_EVENT_TYPES = [
  ...NODE_STATE_EVENT_TYPES,
  DEFERRED_NODE_USAGE_EVENT_TYPE,
  RUN_BUDGET_WORK_UNIT_EVENT_TYPE,
  'fan_out_instances',
] as const;
type DagResumeEventType = (typeof DAG_RESUME_EVENT_TYPES)[number];
const dagResumeEventTypes = new Set<string>(DAG_RESUME_EVENT_TYPES);

type FoldedRow = DagResumeEvent & { step_name: string; event_type: DagResumeEventType };
type NodeRecord = ReadNodeRecordEvent;

function isFoldedRow(row: DagResumeEvent): row is FoldedRow {
  return Boolean(row.step_name) && dagResumeEventTypes.has(row.event_type);
}

/** A plan row whose data cannot be read is skipped, as one whose instances do not parse. */
function foldFanOutInstances(fold: ResumeFold, row: FoldedRow): void {
  const decoded = decodeEventData(row.data);
  if (!decoded.readable) {
    const errorName = decoded.error.name;
    warnUnreadableEventData({
      errorName,
      runId: fold.runId,
      stepName: row.step_name,
      data: row.data,
    });
    return;
  }
  if (fold.fanOutSnapshots.has(row.step_name)) return;
  const snapshots = parseFanOutSnapshots(decoded.data.instances);
  if (snapshots !== undefined) fold.fanOutSnapshots.set(row.step_name, snapshots);
}

function foldAgentAttempt(fold: ResumeFold, record: NodeRecord): void {
  const metadata = record.metadata;
  if (metadata?.node.kind !== 'agent' || metadata.accounting !== 'node') return;
  const attemptId = metadata.attempt.id;
  if (record.eventType === 'node_started') {
    fold.openAgentAttempts.set(attemptId, record.path);
    return;
  }
  if (record.eventType !== 'node_completed' && record.eventType !== 'node_failed') return;
  fold.openAgentAttempts.delete(attemptId);
  if (fold.settledAgentAttempts.has(attemptId)) return;
  fold.settledAgentAttempts.add(attemptId);
  addAttemptSpend(fold.budget, record.path, metadata);
}

function foldInvocation(fold: ResumeFold, record: NodeRecord): void {
  if (record.metadata) foldExecutedInvocation(fold, record, record.metadata);
  else forgetReplayedInvocations(fold, record);
}

function foldExecutedInvocation(
  fold: ResumeFold,
  record: NodeRecord,
  metadata: NodeExecutionMetadata
): void {
  const key = nodeInvocationKey(record.path, metadata.invocation.loopPath);
  if (
    record.eventType === 'node_started' ||
    record.eventType === 'node_suspended' ||
    record.eventType === 'node_failed'
  ) {
    fold.unfinishedInvocations.set(key, metadata);
  } else if (record.eventType === 'node_completed' || record.eventType === 'node_skipped') {
    fold.unfinishedInvocations.delete(key);
  }
  if (record.eventType === 'node_completed') fold.completedExecutions.set(record.path, metadata);
  else fold.completedExecutions.delete(record.path);
}

/**
 * A replay row settles what an earlier pass left unfinished of its node. For a loop group that
 * includes its body: a group that runs fresh must not pick up an inner loop's old checkpoint.
 */
function forgetReplayedInvocations(fold: ResumeFold, record: NodeRecord): void {
  if (!isReplayEvent(record.eventType)) return;
  const { path, data } = record;
  const groupId = data.node?.kind === STORED_LOOP_KIND ? data.node.id : undefined;
  for (const [key, unfinished] of fold.unfinishedInvocations) {
    // Node ids may contain dots, so the path alone does not show that a step is in the body.
    const inBody =
      unfinished.path.startsWith(loopBodyStepNamePrefix(path)) &&
      unfinished.invocation.loopPath.some(frame => frame.groupId === groupId);
    if (unfinished.path === path || inBody) fold.unfinishedInvocations.delete(key);
  }
}

/**
 * A bash/script node's persisted text is a bounded preview once it exceeded the
 * truncation cap; the full bytes were spilled to `node_output_spill_path` at write
 * time (#2726). Prefer the spill so a resumed run's `$node.output`/`.field` sees
 * exactly what a fresh run's in-process consumer would have. A missing/unreadable
 * spill retains the preview and its incompleteness rather than failing resume.
 * Prior-success replay must preserve that provenance for later terminal records.
 *
 * New spills use a unique path per write. Historical events can still point at a
 * reused node-scoped path; the byte-length check detects mismatched lengths but
 * cannot identify an equal-length replacement of those historical spills.
 */
async function readSpilledOutput(
  runId: string,
  stepName: string,
  spillPath: string,
  expectedBytes: number | undefined
): Promise<string | undefined> {
  try {
    const spilled = await readFile(spillPath, 'utf8');
    const spilledBytes = Buffer.byteLength(spilled, 'utf8');
    if (expectedBytes === undefined || spilledBytes === expectedBytes) return spilled;
    getLog().warn(
      { runId, stepName, spillPath, expectedBytes, actualBytes: spilledBytes },
      'db.workflow_dag_node_output_spill_stale'
    );
    tellOperator(
      `The full output of node '${stepName}' in run ${runId} was replaced since, so its shortened text is used.`
    );
  } catch (spillErr) {
    getLog().warn(
      { err: spillErr as Error, runId, stepName, spillPath },
      'db.workflow_dag_node_output_spill_read_failed'
    );
    tellOperator(
      `The full output of node '${stepName}' in run ${runId} could not be read, so its shortened text is used: ${(spillErr as Error).message}`
    );
  }
  return undefined;
}

async function readNodeOutputText(
  runId: string,
  stepName: string,
  data: SerializedNodeData,
  preview: string
): Promise<Pick<PersistedNodeOutput, 'output' | 'outputTruncation'>> {
  const spillPath = data.node_output_spill_path;
  if (spillPath !== undefined) {
    const spilled = await readSpilledOutput(
      runId,
      stepName,
      spillPath,
      data.node_output_original_bytes
    );
    if (spilled !== undefined) return { output: spilled };
  } else if (data.node_output_truncated !== true) {
    return { output: preview };
  }
  return {
    output: preview,
    outputTruncation: {
      originalBytes: data.node_output_original_bytes ?? null,
      spillPath: spillPath ?? null,
    },
  };
}

async function readCompletedOutput(
  fold: ResumeFold,
  stepName: string,
  data: SerializedNodeData,
  preview: string
): Promise<PersistedNodeOutput> {
  const { output, outputTruncation } = await readNodeOutputText(
    fold.runId,
    stepName,
    data,
    preview
  );
  const execution = fold.completedExecutions.get(stepName);
  return {
    output,
    ...(outputTruncation !== undefined ? { outputTruncation } : {}),
    // The node's logical value (#2637), persisted beside its text by the emit
    // sites (and copied forward by node_skipped_prior_success re-emits). Absent
    // on pre-#2637 rows — the executor then falls back to text re-parsing.
    ...(data.structured_output !== undefined ? { structuredOutput: data.structured_output } : {}),
    // The persisted contract owns authorization on resume, especially for a child
    // result whose schema is not available in the parent's definition. The reader
    // already turned a legacy `declared_fields` row into depth-1 paths.
    ...(data.declared_output_paths !== undefined
      ? { declaredOutputPaths: data.declared_output_paths }
      : {}),
    ...(execution !== undefined ? { execution } : {}),
  };
}

async function foldNodeRow(fold: ResumeFold, row: FoldedRow): Promise<NodeRowRead> {
  // Every later node state supersedes reusable success, even when that row
  // carries no output (or its data cannot be read). Only success restores it. An unreadable
  // row leaves its node to the engine fold: unknown outcome, run again by a resume by hand.
  fold.completedNodeOutputs.delete(row.step_name);
  const read = foldUsageRow(fold, row);
  const record = read.readable ? read.record : undefined;
  if (!record) return read;
  foldAgentAttempt(fold, record);
  foldInvocation(fold, record);
  const { eventType, data } = record;
  if (
    (eventType === 'node_completed' || eventType === 'node_skipped_prior_success') &&
    typeof data.node_output === 'string'
  ) {
    fold.completedNodeOutputs.set(
      row.step_name,
      await readCompletedOutput(fold, row.step_name, data, data.node_output)
    );
  }
  return read;
}

/** Fold one row; the node row's read (`readNodeRow`), or no record for any other row. */
async function foldRow(fold: ResumeFold, row: FoldedRow): Promise<NodeRowRead> {
  switch (row.event_type) {
    case RUN_BUDGET_WORK_UNIT_EVENT_TYPE:
      fold.budget.workUnits++;
      return { readable: true, record: undefined };
    case DEFERRED_NODE_USAGE_EVENT_TYPE:
      // An unreadable deferred row is accounting only: the reader marks cost partial.
      return foldUsageRow(fold, row);
    case 'fan_out_instances':
      foldFanOutInstances(fold, row);
      return { readable: true, record: undefined };
    default:
      // Every listed type that is not node state has its case above: a type added to
      // DAG_RESUME_EVENT_TYPES without one fails this check.
      row.event_type satisfies NodeStateEventType;
      return foldNodeRow(fold, row);
  }
}

/**
 * Return completed node outputs and cumulative usage (tokens AND cost) for a workflow
 * run. Used by the DAG executor to restore state when resuming a failed run.
 * A row whose data cannot be read marks cost partial and is otherwise skipped. A node whose
 * latest row is unreadable is not completed, so a resume by hand runs it again; its outcome is
 * unknown (`readNodeRow`, `unknownOutcomes`), so no automatic claim gets that far.
 *
 * Which nodes failed is not decided here: it is each node's state in the engine fold
 * (`foldRunNodeStates`, over the rows this fold read), so a failed attempt followed by a
 * scheduled retry is not a failure, as the terminal record and the run views show it.
 *
 * Both usage axes are summed from `node_completed`, `node_failed` and `node_deferred_usage`
 * rows, and only from rows whose `nodeCostScope` is their own spend. Failed rows contribute
 * spend but never completed outputs, so their nodes remain eligible for resume. A
 * deferred-usage row is accounting only: it never changes lifecycle state or output.
 *
 * This makes a run's total MONEY BURNED, not the cost of the surviving path — the
 * figure an operator watching a budget wants, and a deliberate change from what the
 * number meant before failed rows were summed (#2654). Three consequences follow, all
 * intended:
 *
 * - The same node's first and second attempt both count. A node that failed at $0.02
 *   and succeeded at $0.03 on resume contributes $0.05, because both rows are real
 *   spend.
 * - `retry:` counts every attempt, for the same reason — `runNodeRetryLoop` writes one
 *   event per attempt.
 * - An `always_run` node re-executes on every resume pass and its spend accrues each
 *   time.
 *
 * A resumed run's total therefore exceeds what the surviving path cost, and grows with
 * each resume. That is the point; it is not double counting, which is what the two
 * exclusions below prevent.
 *
 * Cache axes sum over the rows that reported them and carry `cachePartial` when any row
 * did not, so a pre-#2654 row narrows the cache total instead of erasing it. Two
 * distinct duplication hazards:
 *
 * - `node_skipped_prior_success` rows replay a node an earlier pass already counted, so
 *   counting them would multiply that node's usage by the number of resume passes.
 * - `total`-scope rows are derived from other rows already in this log — a
 *   `loop_group`'s roll-up restates the `cost_usd` its own `<groupId>.<nodeId>` body rows
 *   carry, so summing both counts that group twice (#2469).
 *
 * Rows written before the `aggregate` marker existed carry no flag, so a run that
 * completed a loop_group under an older build and is resumed under this one can still
 * double-count its cost. Bounded and self-clearing: only cost is affected (the roll-up
 * never carried `tokens`), and only until those runs reach a terminal state.
 *
 * The run budget (`budget`) is folded separately and fails closed: it counts one
 * work unit per `run_budget_work_unit` row and charges each own-scope `agent` attempt
 * through `addAttemptSpend`, so an attempt whose cost is unreported, partial or
 * invalid, or one that started and never reached a terminal row, marks spend
 * unavailable instead of adding nothing as the telemetry total does.
 */
export async function foldDagResumeSnapshot(
  rows: readonly DagResumeEvent[],
  workflowRunId: string
): Promise<DagResumeSnapshot> {
  const fold: ResumeFold = {
    ...newDagUsageFold(workflowRunId),
    completedNodeOutputs: new Map(),
    fanOutSnapshots: new Map(),
    unfinishedInvocations: new Map(),
    completedExecutions: new Map(),
    budget: emptyRunBudgetUsage(),
    openAgentAttempts: new Map(),
    settledAgentAttempts: new Set(),
  };
  const reads: NodeRowRead[] = [];
  for (const row of rows.filter(isFoldedRow)) reads.push(await foldRow(fold, row));
  // Node state is the engine fold's: a node is failed as the terminal record and
  // every other reader see it. No graph, so only nodes with rows appear.
  const failedNodes = new Map<string, PriorFailedNode>();
  const { nodes } = foldRunNodeStates({ id: workflowRunId, metadata: {} }, reads);
  for (const node of nodes) {
    if (node.state === 'failed') {
      failedNodes.set(node.node_id, {
        error: node.error ?? 'the node failed in an earlier pass',
        ...(node.failure_kind !== undefined ? { failureKind: node.failure_kind } : {}),
      });
    }
  }
  for (const path of fold.openAgentAttempts.values()) {
    fold.budget.costUnavailable ??= { path, reason: 'interrupted' };
  }
  return {
    reportedChildUsage: fold.reportedChildUsage,
    unattributedChildUsagePaths: fold.unattributedChildUsagePaths,
    unsettledChildNodes: unsettledChildNodes(fold),
    unfinishedInvocations: fold.unfinishedInvocations,
    completedNodeOutputs: fold.completedNodeOutputs,
    failedNodes,
    fanOutSnapshots: fold.fanOutSnapshots,
    ...countedUsage(fold),
    budget: fold.budget,
  };
}
