import { z } from 'zod';
import { createLogger } from '@archon/paths';
import { modelCallUsageSchema } from '@archon/provider-contract';
import { NODE_STATE_EVENT_TYPES } from './store';
import {
  nodeExecutionMetadataSchema,
  nodeExecutionMetadataPayloadSchema,
  nodeInvocationSchema,
  type NodeExecutionMetadata,
  type NodeInvocation,
} from './schemas/node-execution';
import {
  DEFERRED_NODE_USAGE_EVENT_TYPE,
  NODE_EXECUTION_EVENT_TYPES,
  isPersistedExecType,
  serializedDeferredNodeUsageDataSchema,
  serializedNodeDataSchema,
  type SerializedNodeData,
  type SerializedNodeEvent,
  type SerializedDeferredNodeUsageEvent,
} from './node-record-serialization';
import { outputPathsFromRootFields } from './output-ref';

export interface NodeRecordEventEnvelope {
  workflow_run_id: string;
  step_name?: string | null;
  event_type: string;
  data?: unknown;
}

export interface ReadNodeRecordEvent {
  workflowRunId: string;
  path: string;
  eventType: SerializedNodeEvent['event_type'];
  data: SerializedNodeData;
  /** Raw values retained so accounting can diagnose malformed historical usage. */
  rawUsage: { tokens?: unknown; tokensUnknown?: boolean; costUsd?: unknown; costPartial?: boolean };
  metadata?: NodeExecutionMetadata;
}

export function isExecNodeRecord(record: ReadNodeRecordEvent): boolean {
  return record.metadata
    ? record.metadata.node.kind === 'exec'
    : isPersistedExecType(record.data.type);
}

const eventDataSchema = z.record(z.string(), z.unknown());
const eventTypes = new Set<string>(NODE_STATE_EVENT_TYPES);
const executionEventTypes = new Set<string>(Object.values(NODE_EXECUTION_EVENT_TYPES));
const metadataKeys = Object.keys(nodeExecutionMetadataPayloadSchema.shape);
const requiredMetadataKeys = Object.entries(nodeExecutionMetadataPayloadSchema.shape)
  .filter(([, schema]) => !schema.isOptional())
  .map(([key]) => key);

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  return (cachedLog ??= createLogger('workflow.node-record-reader'));
}

const callsSchema = modelCallUsageSchema.array();
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Token usage with an unreadable `calls` list replaced by `callsPartial`; else unchanged. */
function withReadableCalls(tokens: unknown): { tokens: unknown; dropped: boolean } {
  if (
    !isObject(tokens) ||
    tokens.calls === undefined ||
    callsSchema.safeParse(tokens.calls).success
  )
    return { tokens, dropped: false };
  const { calls: _unreadable, ...rest } = tokens;
  return { tokens: { ...rest, callsPartial: true }, dropped: true };
}

/** An execution spend whose provider tokens went through {@link withReadableCalls}. */
function spendWithReadableCalls(spend: unknown): { spend: unknown; dropped: boolean } {
  if (!isObject(spend) || !isObject(spend.tokens) || spend.tokens.source !== 'provider')
    return { spend, dropped: false };
  const { tokens, dropped } = withReadableCalls(spend.tokens.value);
  return dropped
    ? { spend: { ...spend, tokens: { ...spend.tokens, value: tokens } }, dropped }
    : { spend, dropped };
}

/**
 * Request evidence (`calls`) is optional: one that cannot be read must not fail the record
 * carrying it, or block a resume. It is dropped and the breakdown marked partial, as an
 * unreadable cache axis is dropped, before the record's own fields are validated strictly.
 * The list can be large, so the warning names where it was, not what it held.
 */
export function readableRequestEvidence(
  raw: Record<string, unknown>,
  keys: { tokens?: string[]; spend?: string[] },
  context: Record<string, unknown>
): Record<string, unknown> {
  const fields: string[] = [];
  const result: Record<string, unknown> = { ...raw };
  for (const key of keys.tokens ?? []) {
    const { tokens, dropped } = withReadableCalls(raw[key]);
    if (dropped) {
      result[key] = tokens;
      fields.push(key);
    }
  }
  for (const key of keys.spend ?? []) {
    const { spend, dropped } = spendWithReadableCalls(raw[key]);
    if (dropped) {
      result[key] = spend;
      fields.push(key);
    }
  }
  if (fields.length === 0) return raw;
  getLog().warn({ ...context, fields }, 'workflow.node_record_calls_invalid_ignored');
  return result;
}

const recordUsageKeys = { tokens: ['tokens'], spend: ['spend', 'loopBaseline'] };

/**
 * The provider a usage-limit wait on `nodeId` waits for: the provider the node's latest
 * `node_failed` record was bound to. A loop group or composed fan-out is bound to none, and
 * no record says which descendant's limit it forwarded, so its wait names no provider
 * rather than a guessed one.
 */
export function limitFailureProvider(
  events: ReadonlyMap<
    string,
    readonly { step_name: string | null; data: Record<string, unknown> }[]
  >,
  runId: string,
  nodeId: string
): string | undefined {
  const latest = (events.get(runId) ?? []).filter(event => event.step_name === nodeId).at(-1);
  return serializedNodeDataSchema.shape.provider.safeParse(latest?.data.provider).data;
}

export function readNodeRecordData(value: unknown): Record<string, unknown> {
  return eventDataSchema.parse(typeof value === 'string' ? JSON.parse(value) : (value ?? {}));
}

/**
 * A stored row's data, or undefined after a warning when it is not JSON. Every fold of a
 * run's node rows treats such a row the same way: unreadable, so it folds by its type only
 * and the rows after it still count. A JSON.parse error message quotes the rejected input,
 * which may hold user text, so the warning carries the error's name and the data's length,
 * never the error or the data.
 */
export function readNodeRowData(
  runId: string,
  row: { step_name?: string | null; data?: unknown }
): Record<string, unknown> | undefined {
  if (typeof row.data !== 'string') return readNodeRecordData(row.data);
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.data);
  } catch (parseErr) {
    getLog().warn(
      {
        errorName: (parseErr as Error).name,
        dataLength: row.data.length,
        runId,
        stepName: row.step_name,
      },
      'db.workflow_dag_node_output_parse_failed'
    );
    return undefined;
  }
  return readNodeRecordData(parsed);
}

/** Whether a row of this type records an execution of its own, with invocation lineage. */
export function isNodeExecutionEventType(eventType: string): boolean {
  return executionEventTypes.has(eventType);
}

function projectSerializedData(raw: Record<string, unknown>): SerializedNodeData {
  const projected: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(serializedNodeDataSchema.shape)) {
    if (!Object.hasOwn(raw, key)) continue;
    if (key === 'declared_output_paths' || key === 'child_usage') {
      projected[key] = serializedNodeDataSchema.shape[key].unwrap().parse(raw[key]);
      continue;
    }
    const parsed = schema.safeParse(raw[key]);
    if (parsed.success) projected[key] = parsed.data;
  }
  const data = projected as SerializedNodeData;
  // A row written before nested paths carries only the root-field projection.
  if (data.declared_output_paths === undefined && data.declared_fields !== undefined) {
    data.declared_output_paths = outputPathsFromRootFields(data.declared_fields);
  }
  return data;
}

function failedLifecycle(
  data: SerializedNodeData
): Extract<NodeExecutionMetadata['lifecycle'], { status: 'failed' }> | undefined {
  return typeof data.error === 'string'
    ? {
        status: 'failed',
        error: data.error,
        ...(data.exit_code !== undefined ? { exitCode: data.exit_code } : {}),
        ...(data.retryable === false ? { retryable: false } : {}),
        ...(data.failure_kind !== undefined ? { failureKind: data.failure_kind } : {}),
        ...(data.provider_failure !== undefined ? { providerFailure: data.provider_failure } : {}),
      }
    : undefined;
}

function lifecycleFor(
  eventType: SerializedNodeEvent['event_type'],
  data: SerializedNodeData
): NodeExecutionMetadata['lifecycle'] | undefined {
  switch (eventType) {
    case 'node_started':
      return { status: 'started' };
    case 'node_completed':
      return { status: 'completed' };
    case 'node_failed':
      return failedLifecycle(data);
    case 'node_skipped':
      return data.reason !== undefined &&
        data.reason !== 'stale_dependency' &&
        data.cause !== undefined
        ? { status: 'skipped', reason: data.reason, cause: data.cause }
        : undefined;
    case 'node_suspended': {
      const point = nodeExecutionMetadataSchema.shape.lifecycle.options[4].shape.point.safeParse(
        data.suspend_point
      );
      return point.success ? { status: 'suspended', point: point.data } : undefined;
    }
    case 'node_skipped_prior_success':
    case 'node_always_run_reset':
    case 'node_prior_cache_invalidated':
    case 'node_retry_scheduled':
      return undefined;
  }
  return eventType satisfies never;
}

export function readNodeRecordEvent(
  envelope: NodeRecordEventEnvelope
): ReadNodeRecordEvent | undefined {
  if (!envelope.step_name || !eventTypes.has(envelope.event_type)) return undefined;
  const eventType = envelope.event_type as SerializedNodeEvent['event_type'];
  const raw = readableRequestEvidence(readNodeRecordData(envelope.data), recordUsageKeys, {
    runId: envelope.workflow_run_id,
    path: envelope.step_name,
  });
  const data = projectSerializedData(raw);
  const isExecutionEvent = executionEventTypes.has(eventType);
  const hasMetadata = isExecutionEvent && metadataKeys.some(key => Object.hasOwn(raw, key));
  let metadata: NodeExecutionMetadata | undefined;
  if (hasMetadata) {
    if (requiredMetadataKeys.some(key => !Object.hasOwn(raw, key)))
      throw new Error('Node execution metadata is incomplete');
    const lifecycle = lifecycleFor(eventType, data);
    if (lifecycle === undefined) throw new Error('Node execution lifecycle is invalid');
    metadata = nodeExecutionMetadataSchema.parse({
      ...raw,
      runId: envelope.workflow_run_id,
      path: envelope.step_name,
      lifecycle,
    });
  }
  return {
    workflowRunId: envelope.workflow_run_id,
    path: envelope.step_name,
    eventType,
    data,
    rawUsage: {
      ...(Object.hasOwn(raw, 'tokens') ? { tokens: raw.tokens } : {}),
      ...(metadata?.spend.tokens.source === 'unavailable' &&
      metadata.spend.tokens.reason === 'incomplete'
        ? { tokensUnknown: true }
        : {}),
      ...(Object.hasOwn(raw, 'cost_usd') ? { costUsd: raw.cost_usd } : {}),
      ...(data.cost_partial ? { costPartial: true } : {}),
    },
    ...(metadata === undefined ? {} : { metadata }),
  };
}

export function nodeInvocationKey(path: string, loopPath: NodeInvocation['loopPath']): string {
  return JSON.stringify([path, loopPath]);
}

const nodeInvocationKeySchema = z.tuple([z.string(), nodeInvocationSchema.shape.loopPath]);

/** Inverse of {@link nodeInvocationKey}; throws on a key it did not produce. */
export function parseNodeInvocationKey(key: string): {
  path: string;
  loopPath: NodeInvocation['loopPath'];
} {
  const [path, loopPath] = nodeInvocationKeySchema.parse(JSON.parse(key));
  return { path, loopPath };
}

export function readDeferredNodeUsageEvent(envelope: NodeRecordEventEnvelope):
  | (Pick<ReadNodeRecordEvent, 'path' | 'rawUsage'> & {
      data: SerializedDeferredNodeUsageEvent['data'];
    })
  | undefined {
  if (!envelope.step_name || envelope.event_type !== DEFERRED_NODE_USAGE_EVENT_TYPE)
    return undefined;
  const raw = readableRequestEvidence(readNodeRecordData(envelope.data), recordUsageKeys, {
    runId: envelope.workflow_run_id,
    path: envelope.step_name,
  });
  const data = serializedDeferredNodeUsageDataSchema.parse(projectSerializedData(raw));
  return {
    path: envelope.step_name,
    data,
    rawUsage: {
      tokens: raw.tokens,
      tokensUnknown:
        data.spend?.tokens.source === 'unavailable' && data.spend.tokens.reason === 'incomplete',
      costUsd: raw.cost_usd,
    },
  };
}
