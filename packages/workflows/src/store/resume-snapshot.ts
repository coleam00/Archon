import type { RunUsageFigures } from '../dag/usage';
import type { FanOutInstanceSnapshot } from '../fan-out-identity';
import type { DeclaredOutputPaths } from '../output-ref';
import type { RunBudgetUsage } from '../run-budget';
import type { NodeExecutionMetadata, NodeFailureKind } from '../schemas/node-execution';
import type { WorkflowEventType } from './event-types';

/**
 * One completed node's persisted result, as rehydrated for resume (#2637).
 * `structuredOutput` is the logical value the node's `node_completed` event carried
 * under `structured_output`; absent for text-only nodes and rows persisted before
 * the key existed — those degrade to text re-parsing, the pre-#2637 behavior.
 * `declaredOutputPaths` is the field-path contract the node completed under. Resume
 * uses it only for a producer whose loaded definition states no contract, such as a
 * `workflow:` node whose contract is the child's; a local producer's own schema wins.
 * A row with only the legacy `declared_fields` reads as depth-1 paths.
 */
export interface PersistedNodeOutput {
  output: string;
  structuredOutput?: unknown;
  declaredOutputPaths?: DeclaredOutputPaths;
  /** Present only when resume recovered a preview rather than the full text.
   * Replay must retain this original provenance instead of certifying the preview. */
  outputTruncation?: { originalBytes: number | null; spillPath: string | null };
  /**
   * The execution facts of the completion this output came from, carried across prior-
   * success replays so a resumed consumer reads the same producer record a fresh run
   * would (`$node.execution.checkoutStart`). Absent on rows written before those facts.
   */
  execution?: NodeExecutionMetadata;
}

/** A node whose latest record in a prior pass is its failure. */
export interface PriorFailedNode {
  error: string;
  failureKind?: NodeFailureKind;
}

export interface DagResumeSnapshot extends RunUsageFigures {
  /** Completeness of the retained cost contributions, independent of reusable outputs. */
  costPartial?: boolean;
  /** Cumulative usage already reported for each child run, keyed by child run id. */
  reportedChildUsage?: Map<string, RunUsageFigures>;
  /** Historical workflow spend with no unambiguous child attribution, keyed by path. */
  unattributedChildUsagePaths?: Set<string>;
  /** Latest unfinished invocation, keyed by canonical path and enclosing loop lineage. */
  unfinishedInvocations?: Map<string, NodeExecutionMetadata>;
  /** Already counted carried loop spend, keyed by invocation id, surviving later gates. */
  loopUsageBaselines?: Map<string, NodeExecutionMetadata['spend']>;
  completedNodeOutputs: Map<string, PersistedNodeOutput>;
  /** Nodes whose latest record is `node_failed`; a run continued after a pause replays them. */
  failedNodes: Map<string, PriorFailedNode>;
  /** First durable ordered snapshot for each instance-qualified composed fan-out scope. */
  fanOutSnapshots: Map<string, readonly FanOutInstanceSnapshot[]>;
  /** Node/instance starts with no later terminal event, in lifecycle order. */
  unresolvedNodeStarts: Set<string>;
  /**
   * Run-budget consumption rebuilt from work-unit rows and `agent` attempt rows. Kept apart
   * from `costUsd`, which is telemetry and cannot tell unknown spend from none.
   */
  budget: RunBudgetUsage;
}

/**
 * A workflow event row as a usage fold reads it: `data` is the stored JSON text (a SQL read) or
 * an already-decoded record (the file store). `decodeEventData` tells the two apart.
 */
export interface DagUsageEventRow {
  step_name?: string | null;
  event_type: string;
  data?: string | Record<string, unknown>;
}

/** The reads a usage fold makes: a run's usage rows, and the resume snapshot folded from them. */
export interface IUsageHistoryStore {
  /**
   * Rows of the given types for a usage fold or another fold of node rows: each run's rows in
   * durable order, an entry (possibly empty) for every requested run, and `data` as the backend
   * stored it. Unlike `listEventsForRuns`, a row whose data does not parse is neither rejected
   * nor replaced: the fold's reader (`readNodeRow`, or `foldUsageRow` for usage) alone decides
   * which rows it can read.
   */
  listUsageHistories(
    runIds: readonly string[],
    eventTypes: readonly WorkflowEventType[]
  ): Promise<Map<string, DagUsageEventRow[]>>;
  /**
   * Return completed node outputs and cumulative token usage from a prior DAG
   * workflow run. Used for resume hydration so completed nodes are skipped and
   * the run-level token tally includes every execution of the run.
   *
   * Throws on DB error — caller (executor.ts) owns the degradation policy.
   */
  getDagResumeSnapshot(workflowRunId: string): Promise<DagResumeSnapshot>;
}
