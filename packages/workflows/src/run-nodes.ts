/**
 * The nodes of a run with what its events record of each: the one fold behind the node list of a
 * run's document (`runNodes`, `runLoopRounds`) and the CLI's node lines (`buildNodeSummaries`).
 * Each node's state is the engine's (`buildRunNodeStates`); this adds the details.
 */
import { z } from 'zod';
import {
  isExecNodeRecord,
  readNodeRecordData,
  readNodeRecordEvent,
  type ReadNodeRecordEvent,
} from './node-record-reader';
import { NODE_REPLAY_EVENT_TYPES } from './node-record-serialization';
import { fanOutOutcomeSchema, type FanOutOutcome } from './schemas/fan-out-outcome';
import { nodeArtifactLoopFrameSchema } from './schemas/node-artifact';
import {
  nodeExecutionMetadataSchema,
  nodeFailureKindSchema,
  type NodeExecutionMetadata,
  type NodeFailureKind,
} from './schemas/node-execution';
import {
  nodeSkipReasonSchema,
  nodeStateSchema,
  skipCauseSchema,
  type NodeState,
} from './schemas/node-state';
import type { RunNodeState } from './schemas/terminal-record';
import type { WorkflowEventRow } from './schemas/workflow-event';
import type { SkipCause, WorkflowRun } from './schemas/workflow-run';
import { buildLoopRounds, buildRunNodeStates } from './terminal-record';

export interface NodeSummary {
  nodeId: string;
  state: NodeState;
  startedAt?: string;
  durationMs?: number;
  outputPreview?: string;
  output?: string;
  outputTruncated?: boolean;
  error?: string;
  /** Why the node failed, as recorded: the name a `retry.on_error` policy targets. */
  failureKind?: NodeFailureKind;
  exitCode?: number;
  /** Set when the failure is "a live child run blocks this node"; abandoning it unblocks. */
  blockedOnChildRunId?: string;
  cause?: SkipCause;
  execution?: NodeExecutionMetadata;
  /** Every provider session id the node's attempts and loop iterations recorded, in order. */
  sessionIds?: string[];
  /** A `workflow:` fan-out node's per-slot record. */
  fanOutOutcome?: FanOutOutcome;
}

function fanOutFields(outcome: FanOutOutcome | undefined): Pick<NodeSummary, 'fanOutOutcome'> {
  return outcome === undefined ? {} : { fanOutOutcome: outcome };
}

function outputFields(
  data: ReadNodeRecordEvent['data']
): Pick<NodeSummary, 'output' | 'outputTruncated' | 'outputPreview'> {
  const output = data.node_output;
  if (output === undefined) return {};
  return {
    output,
    outputTruncated: data.node_output_truncated ?? false,
    outputPreview: previewOutput(output),
  };
}

/** The start of a node's output, as a list of nodes shows it. */
export function previewOutput(output: string): string {
  return output.slice(0, 200) + (output.length > 200 ? '...' : '');
}

/**
 * Derive per-node summaries from a run's workflow events. Each node's state is the
 * engine's (`buildRunNodeStates`, the fold the terminal record and the API read), so a
 * failed attempt followed by a scheduled retry reads as running here too. This fold adds
 * the details: timing, output, error, execution and loop iterations' session ids.
 * node_skipped and node_skipped_prior_success mean opposite things and are handled
 * separately; a resume reset (node_always_run_reset, node_prior_cache_invalidated)
 * drops the node's details.
 */
export function buildNodeSummaries(events: readonly WorkflowEventRow[]): NodeSummary[] {
  const details = nodeDetails(events);
  const states = buildRunNodeStates({ id: events[0]?.workflow_run_id ?? '', metadata: {} }, events);
  return states.map(({ node_id, state }) => ({
    nodeId: node_id,
    ...details.get(node_id),
    state,
  }));
}

/** What the events say of each node beyond its state, by node path. */
function nodeDetails(events: readonly WorkflowEventRow[]): ReadonlyMap<string, NodeDetails> {
  const fold: NodeSummaryFold = {
    startTimes: new Map(),
    summaries: new Map(),
    sessionIds: new Map(),
  };
  for (const event of events) foldNodeEvent(fold, event);
  const { summaries, sessionIds } = fold;
  for (const [nodeId, ids] of sessionIds)
    summaries.set(nodeId, { ...(summaries.get(nodeId) ?? { nodeId }), sessionIds: ids });
  return summaries;
}

/** What a summary says beyond its state, which the engine fold owns. */
type NodeDetails = Omit<NodeSummary, 'state'>;

interface NodeSummaryFold {
  startTimes: Map<string, number>;
  summaries: Map<string, NodeDetails>;
  /**
   * Kept apart from `summaries`, which a retry's node_started resets: earlier attempts'
   * sessions stay listed.
   */
  sessionIds: Map<string, string[]>;
}

function foldNodeEvent(fold: NodeSummaryFold, event: WorkflowEventRow): void {
  const nodeId = event.step_name;
  if (!nodeId) return;
  if (event.event_type === 'loop_iteration_completed') {
    recordSession(fold, nodeId, readNodeRecordData(event.data).session_id);
    return;
  }
  const record = readNodeRecordEvent(event);
  if (!record) return;
  recordSession(fold, nodeId, record.data.session_id);
  if (record.eventType === 'node_started') {
    fold.startTimes.set(nodeId, new Date(event.created_at).getTime());
  }
  const next = nextNodeSummary(
    nodeId,
    record,
    event.created_at,
    fold.summaries.get(nodeId),
    fold.startTimes.get(nodeId)
  );
  if (next === undefined) return;
  if (next !== null) {
    fold.summaries.set(nodeId, next);
    return;
  }
  // A resume reset drops the node's details; the prior attempt's start time went with them.
  fold.summaries.delete(nodeId);
  fold.startTimes.delete(nodeId);
}

function recordSession(fold: NodeSummaryFold, nodeId: string, sessionId: unknown): void {
  if (typeof sessionId !== 'string') return;
  const ids = fold.sessionIds.get(nodeId) ?? [];
  if (!ids.includes(sessionId)) fold.sessionIds.set(nodeId, [...ids, sessionId]);
}

/**
 * The node's details after this record: undefined keeps the current ones, null drops them.
 */
function nextNodeSummary(
  nodeId: string,
  record: ReadNodeRecordEvent,
  createdAt: string,
  existing: NodeDetails | undefined,
  startTime: number | undefined
): NodeDetails | null | undefined {
  const execution = record.metadata;
  switch (record.eventType) {
    case 'node_started':
      // A retry is a new active attempt, so stale terminal details must not
      // leak into the compact current-state summary.
      return { nodeId, startedAt: createdAt, ...executionFields(execution) };
    case NODE_REPLAY_EVENT_TYPES.reset:
    case NODE_REPLAY_EVENT_TYPES.invalidated:
      return null;
    case 'node_suspended':
      return { nodeId, startedAt: existing?.startedAt, ...executionFields(execution) };
    case 'node_retry_scheduled':
      // The failed attempt's error, exit code and output are not the node's: it runs on.
      return { nodeId, startedAt: existing?.startedAt, ...executionFields(existing?.execution) };
    case 'node_completed':
      return {
        nodeId,
        startedAt: existing?.startedAt,
        durationMs: nodeDurationMs(record, createdAt, startTime),
        ...outputFields(record.data),
        ...fanOutFields(record.data.fan_out_outcome),
        ...executionFields(execution),
      };
    case 'node_failed':
      return failedNodeSummary(nodeId, record, createdAt, existing, startTime);
    case 'node_skipped': {
      const parsedCause = skipCauseSchema.safeParse(record.data.cause);
      return {
        nodeId,
        ...(parsedCause.success ? { cause: parsedCause.data } : {}),
        ...executionFields(execution),
      };
    }
    case NODE_REPLAY_EVENT_TYPES.replayed:
      return priorSuccessSummary(nodeId, record, existing);
  }
  return record.eventType satisfies never;
}

/**
 * What a failed bash or script node adds to its summary: the process's exit code and the
 * stdout it wrote. Other failures (agent, composite) stay out of scope, and an empty
 * `node_output` is a failure that never captured stdout — config failures and rows older
 * binaries wrote persist `''` — so it reads as absent.
 */
function execFailureFields(
  data: ReadNodeRecordEvent['data']
): Pick<NodeSummary, 'exitCode' | 'output' | 'outputTruncated' | 'outputPreview'> {
  return {
    ...(data.exit_code !== undefined ? { exitCode: data.exit_code } : {}),
    ...(data.node_output ? outputFields(data) : {}),
  };
}

function failedNodeSummary(
  nodeId: string,
  record: ReadNodeRecordEvent,
  createdAt: string,
  existing: NodeDetails | undefined,
  startTime: number | undefined
): NodeDetails {
  const { data } = record;
  return {
    nodeId,
    startedAt: existing?.startedAt,
    durationMs: nodeDurationMs(record, createdAt, startTime),
    error: data.error ?? 'Unknown error',
    ...(data.failure_kind === undefined ? {} : { failureKind: data.failure_kind }),
    ...(isExecNodeRecord(record) ? execFailureFields(data) : {}),
    ...(data.blocked_on_child_run_id === undefined
      ? {}
      : { blockedOnChildRunId: data.blocked_on_child_run_id }),
    ...fanOutFields(data.fan_out_outcome),
    ...executionFields(record.metadata),
  };
}

/**
 * The opposite of node_skipped: the node ran and succeeded on an earlier pass, and this
 * resume declined to re-run it. The engine re-emits one per resume pass — including its
 * own durable-wait continuation — so folding these into `skipped` reported completed
 * work as never run, and the last write erased the original duration and output (#2973).
 * The earlier node_completed summary is the truth about the run, so never overwrite it.
 * A reset left nothing to keep: the prior attempt's details went with it.
 */
function priorSuccessSummary(
  nodeId: string,
  record: ReadNodeRecordEvent,
  existing: NodeDetails | undefined
): NodeDetails | undefined {
  if (existing !== undefined) return undefined;
  // The original node_completed is not in this log or was reset. The
  // replay still carries the prior output, so report the success it
  // describes; there is no start time to derive a duration from.
  return { nodeId, ...outputFields(record.data) };
}

function nodeDurationMs(
  record: ReadNodeRecordEvent,
  createdAt: string,
  startTime: number | undefined
): number | undefined {
  const derived = startTime !== undefined ? new Date(createdAt).getTime() - startTime : undefined;
  return record.metadata?.timing.durationMs ?? derived;
}

function executionFields(
  execution: NodeExecutionMetadata | undefined
): Pick<NodeSummary, 'execution'> {
  return execution === undefined ? {} : { execution };
}

/** What a node of a run's document says at any time. */
const nodeStateFields = {
  nodeId: z.string(),
  state: nodeStateSchema,
  error: z.string().optional(),
  /** Why the node failed, as recorded: the name a `retry.on_error` policy targets. */
  failureKind: nodeFailureKindSchema.optional(),
  /** Why the node was skipped, and the condition or node that skipped it. */
  reason: nodeSkipReasonSchema.optional(),
  cause: skipCauseSchema.optional(),
  /** The record of each slot of a `workflow:` fan-out node, unfinished ones included. */
  fanOutOutcome: fanOutOutcomeSchema.optional(),
};

/** What it adds when its details are asked for. */
const nodeOutputFields = {
  startedAt: z.string().optional(),
  durationMs: z.number().optional(),
  output: z.string().optional(),
  outputTruncated: z.boolean().optional(),
};

export const runNodeSchema = z.object({
  ...nodeStateFields,
  ...nodeOutputFields,
  exitCode: z.number().optional(),
  /** The run that keeps the node from continuing; abandoning that run frees it. */
  blockedOnChildRunId: z.string().optional(),
  /** What ran the node: provider, model, attempt, timing and spend. */
  execution: nodeExecutionMetadataSchema.optional(),
  /** Every provider session the node's attempts and loop iterations used, in order. */
  sessionIds: z.array(z.string()).optional(),
});
type RunNode = z.infer<typeof runNodeSchema>;

/** One iteration of the innermost loop in `path`, whose frames go from the outermost loop in. */
export const runLoopRoundSchema = z.object({
  path: z.array(nodeArtifactLoopFrameSchema),
  nodes: z.array(
    z.object({ ...nodeStateFields, ...nodeOutputFields, structuredOutput: z.unknown().optional() })
  ),
});
type RunLoopRound = z.infer<typeof runLoopRoundSchema>;

/** `verbose` adds each node's output, timing, execution and provider sessions. */
interface NodeDetail {
  verbose: boolean;
}
type NodeRun = Pick<WorkflowRun, 'id' | 'metadata'>;

function nodeStateOf(node: RunNodeState) {
  return {
    nodeId: node.node_id,
    state: node.state,
    error: node.error,
    failureKind: node.failure_kind,
    reason: node.reason,
    cause: node.cause,
    fanOutOutcome: node.fan_out_outcome,
  };
}

/** Each node of `run`, those it has not reached included. */
export function runNodes(
  run: NodeRun,
  events: readonly WorkflowEventRow[],
  { verbose }: NodeDetail
): RunNode[] {
  const states = buildRunNodeStates(run, events);
  if (!verbose) return states.map(nodeStateOf);
  const details = nodeDetails(events);
  return states.map(node => {
    const detail = details.get(node.node_id);
    return {
      ...nodeStateOf(node),
      startedAt: detail?.startedAt,
      durationMs: detail?.durationMs,
      output: detail?.output,
      outputTruncated: detail?.outputTruncated,
      exitCode: detail?.exitCode,
      blockedOnChildRunId: detail?.blockedOnChildRunId,
      execution: detail?.execution,
      sessionIds: detail?.sessionIds,
    };
  });
}

/** Each round of each loop `run` entered (`buildLoopRounds`); empty for a run that did not loop. */
export function runLoopRounds(
  run: NodeRun,
  events: readonly WorkflowEventRow[],
  { verbose }: NodeDetail
): RunLoopRound[] {
  return buildLoopRounds(run, events).map(round => ({
    path: round.loop_group_path,
    nodes: round.nodes.map(node => ({
      ...nodeStateOf(node),
      ...(verbose
        ? {
            startedAt: node.started_at,
            durationMs: node.duration_ms,
            output: node.output,
            outputTruncated: node.output_truncated,
            structuredOutput: node.structured_output,
          }
        : {}),
    })),
  }));
}
