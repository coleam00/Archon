import type { NodeDescriptor, NodeStateRecord } from './schemas/node-execution';
import { describeExecutionNode } from './node-execution';
import {
  serializeNodeStateRecord,
  serializeNodeTranscript,
  serializeNodeEmitter,
  serializeNodeOutput,
  nodeDisplayName,
  withComposedOrigin,
  type NodeExecutionResult,
  type SessionContinuation,
} from './node-record-serialization';
import type { WorkflowDeps } from './deps';
import type { DagNode } from './schemas';
import type { WorkflowEvent } from './logger';
import { logWorkflowEvent } from './logger';
import type { WorkflowEmitterEvent } from './event-emitter';
import { getWorkflowEventEmitter } from './event-emitter';

import type { NodeStateEventInput, DurableNodeEventInput } from './store';
import {
  readNodeRecordEvent,
  type NodeRecordEventEnvelope,
  type ReadNodeRecordEvent,
} from './node-record-reader';

/** Storage rejection must leave node retry policy and reach the run failure boundary. */
export class NodeEventWriteError extends Error {
  constructor(event: DurableNodeEventInput, cause: unknown) {
    const originalFailure = event.event_type === 'node_failed' ? event.data?.error : undefined;
    super(
      `Could not persist ${event.event_type} for ${event.step_name ?? 'unknown node'}: ${cause instanceof Error ? cause.message : String(cause)}${typeof originalFailure === 'string' ? `; original node failure: ${originalFailure}` : ''}`,
      { cause }
    );
    this.name = 'NodeEventWriteError';
  }
}

export async function persistNodeEvent(
  store: Pick<WorkflowDeps['store'], 'persistWorkflowEvent'>,
  event: DurableNodeEventInput
): Promise<void> {
  try {
    await store.persistWorkflowEvent(event);
  } catch (error) {
    throw new NodeEventWriteError(event, error);
  }
}

/** The authored node a state fact is about; its kind and source name it in the transcript. */
export type NodeStateSubject = DagNode;

/**
 * The three sinks one node-state fact reaches: the durable row, the JSONL transcript,
 * and the in-process emitter. `logDir` is required because a site without a transcript
 * is exactly the silently dropped sink #3255 removes.
 */
export interface DerivedNodeStateSinks {
  logDir: string;
  emitter?: Pick<ReturnType<typeof getWorkflowEventEmitter>, 'emit'>;
}

export interface NodeStateSinks extends DerivedNodeStateSinks {
  store: Pick<WorkflowDeps['store'], 'persistWorkflowEvent'>;
}

function transcriptContent(node: NodeStateSubject, record: ReadNodeRecordEvent): string {
  if (typeof record.data.command === 'string') return record.data.command;
  if (node.kind === 'agent') return node.source.kind === 'command' ? node.source.name : '<inline>';
  if (node.kind === 'exec') return node.runtime === 'sh' ? '<bash>' : '<script>';
  if (typeof record.data.type === 'string') return `<${record.data.type}>`;
  return node.id;
}

function transcriptUsage(data: ReadNodeRecordEvent['data']) {
  return {
    ...(data.cost_usd !== undefined ? { cost_usd: data.cost_usd } : {}),
    ...(data.tokens !== undefined ? { tokens: data.tokens } : {}),
  };
}

export function deriveTranscriptEvent(
  node: NodeStateSubject,
  event: NodeStateEventInput
): Omit<WorkflowEvent, 'ts' | 'workflow_id'> | undefined {
  const record = readNodeRecordEvent(event);
  if (!record) return undefined;
  if (record.metadata) return serializeNodeTranscript(record.metadata);
  const content = transcriptContent(node, record);
  switch (record.eventType) {
    case 'node_started':
      return { type: 'node_start', step: node.id, content };
    case 'node_completed':
      return {
        type: 'node_complete',
        step: node.id,
        content,
        ...(record.data.duration_ms !== undefined ? { duration_ms: record.data.duration_ms } : {}),
        ...transcriptUsage(record.data),
      };
    case 'node_failed':
      return {
        type: 'node_error',
        step: node.id,
        error: record.data.error ?? '',
        ...transcriptUsage(record.data),
      };
    case 'node_skipped':
      return {
        type: 'node_skipped',
        step: node.id,
        content: record.data.reason ?? 'skipped',
        ...(record.data.cause !== undefined ? { cause: record.data.cause } : {}),
      };
    case 'node_skipped_prior_success':
      return { type: 'node_skipped', step: node.id, content: 'prior_success' };
    case 'node_prior_cache_invalidated':
    case 'node_always_run_reset':
    case 'node_retry_scheduled':
      return undefined;
    case 'node_suspended':
      return {
        type: 'node_suspended',
        step: node.id,
        content: record.data.suspend_point ?? 'wait',
      };
    default: {
      const exhaustiveCheck: never = record.eventType;
      throw new Error(`Unhandled NodeStateEventType: ${String(exhaustiveCheck)}`);
    }
  }
}

export function deriveEmitterEvent(
  node: NodeStateSubject,
  event: NodeStateEventInput
): WorkflowEmitterEvent | undefined {
  const record = readNodeRecordEvent(event);
  if (!record) return undefined;
  return emitterEventFromRecord(record, describeExecutionNode(node));
}

/**
 * The emitter event a persisted node row stands for, read from the row alone. A row
 * written without its node descriptor is labelled by its step name.
 */
export function readNodeEmitterEvent(
  row: NodeRecordEventEnvelope
): WorkflowEmitterEvent | undefined {
  const record = readNodeRecordEvent(row);
  if (!record) return undefined;
  return emitterEventFromRecord(record, record.data.node);
}

function emitterNodeFields(record: ReadNodeRecordEvent, node: NodeDescriptor | undefined) {
  if (node === undefined) return { nodeId: record.path, nodeName: record.path };
  return { nodeId: node.id, nodeName: nodeDisplayName(node), ...withComposedOrigin(node) };
}

function emitterEventFromRecord(
  record: ReadNodeRecordEvent,
  node: NodeDescriptor | undefined
): WorkflowEmitterEvent | undefined {
  if (record.metadata) return serializeNodeEmitter(record.metadata);
  const base = { runId: record.workflowRunId, ...emitterNodeFields(record, node) };
  switch (record.eventType) {
    case 'node_started':
      return {
        type: 'node_started',
        ...base,
      };
    case 'node_completed':
      return {
        type: 'node_completed',
        ...base,
        ...(record.data.duration_ms !== undefined ? { duration: record.data.duration_ms } : {}),
        ...(record.data.cost_usd !== undefined ? { costUsd: record.data.cost_usd } : {}),
        ...(record.data.stop_reason !== undefined ? { stopReason: record.data.stop_reason } : {}),
        ...(record.data.num_turns !== undefined ? { numTurns: record.data.num_turns } : {}),
      };
    case 'node_failed':
      return {
        type: 'node_failed',
        ...base,
        error: record.data.error ?? '',
      };
    case 'node_skipped':
      if (
        record.data.reason === undefined ||
        record.data.reason === 'prior_success' ||
        record.data.reason === 'stale_dependency' ||
        record.data.cause === undefined
      )
        return undefined;
      return {
        type: 'node_skipped',
        ...base,
        reason: record.data.reason,
        cause: record.data.cause,
      };
    case 'node_skipped_prior_success':
      return {
        type: 'node_skipped_prior_success',
        ...base,
      };
    case 'node_prior_cache_invalidated':
    case 'node_always_run_reset':
    case 'node_retry_scheduled':
      return undefined;
    case 'node_suspended':
      return undefined;
    default: {
      const exhaustiveCheck: never = record.eventType;
      throw new Error(`Unhandled NodeStateEventType: ${String(exhaustiveCheck)}`);
    }
  }
}

/**
 * Write the two sinks that derive from a node-state row: the JSONL transcript and the
 * in-process emitter. Each already isolates its own I/O (`logWorkflowEvent` logs an
 * append failure; the emitter catches listener errors), so nothing here catches, and a
 * throw is a derivation defect that surfaces instead of degrading to a warning.
 *
 * Call this directly only when the store wrote the row itself, atomically with another
 * operation, and handed it back; `clearWorkflowWaitContext` is that case. Every other
 * site goes through `recordNodeState`.
 */
export async function recordDerivedNodeState(
  sinks: DerivedNodeStateSinks,
  node: NodeStateSubject,
  event: NodeStateEventInput
): Promise<void> {
  const transcript = deriveTranscriptEvent(node, event);
  if (transcript) {
    await logWorkflowEvent(sinks.logDir, event.workflow_run_id, transcript);
  }

  const emitted = deriveEmitterEvent(node, event);
  if (emitted) {
    (sinks.emitter ?? getWorkflowEventEmitter()).emit(emitted);
  }
}

/** Derive transcript and emitter sinks from the exact canonical record already persisted. */
export async function recordDerivedExecution(
  sinks: DerivedNodeStateSinks,
  record: NodeStateRecord
): Promise<void> {
  const transcript = serializeNodeTranscript(record);
  if (transcript) await logWorkflowEvent(sinks.logDir, record.runId, transcript);
  const emitted = serializeNodeEmitter(record);
  if (emitted) (sinks.emitter ?? getWorkflowEventEmitter()).emit(emitted);
}

/** The error a failed node's record holds, its secrets masked: the only one a message may show. */
export function recordedNodeError(result: NodeExecutionResult): string {
  if (result.state !== 'failed') throw new Error(`Expected a failed node, got '${result.state}'`);
  return result.error;
}

/**
 * Write one node-state fact to every sink. The durable row goes first and is awaited:
 * its rejection is a NodeEventWriteError that must reach the run failure boundary. The
 * transcript and the emitter then derive from the same value.
 */
export async function recordNodeState(
  sinks: NodeStateSinks,
  record: NodeStateRecord,
  continuation: SessionContinuation = {}
): Promise<NodeExecutionResult> {
  await persistNodeEvent(sinks.store, serializeNodeStateRecord(record));
  await recordDerivedExecution(sinks, record);
  if (!('cache' in record)) return serializeNodeOutput(record, continuation);
  if (record.cache.action !== 'replayed') return { state: 'pending', output: '' };
  const output = record.cache.output;
  return {
    state: 'completed',
    output: output.text,
    ...(output.structured !== undefined ? { structuredOutput: output.structured } : {}),
    ...(output.declaredOutputPaths !== undefined
      ? { declaredOutputPaths: output.declaredOutputPaths }
      : {}),
  };
}
