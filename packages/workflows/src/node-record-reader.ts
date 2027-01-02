import { tellOperator } from '@archon/paths/operator-warning';
import { z } from 'zod';
import { createLogger } from '@archon/paths';
import { modelCallUsageSchema } from '@archon/provider-contract';
import { NODE_STATE_EVENT_TYPES, type IWorkflowStore } from './store';
import { pausedUsageLimitWait } from './schemas/run-wait';
import type { WorkflowRun } from './schemas/workflow-run';
import {
  nodeExecutionMetadataSchema,
  nodeExecutionMetadataPayloadSchema,
  nodeInvocationSchema,
  type NodeCredential,
  type NodeExecutionMetadata,
  type NodeInvocation,
} from './schemas/node-execution';
import {
  DEFERRED_NODE_USAGE_EVENT_TYPE,
  isPersistedExecType,
  isExecutionEvent,
  type NodeExecutionEventType,
  serializedDeferredNodeUsageDataSchema,
  serializedNodeDataSchema,
  type SerializedNodeData,
  type SerializedNodeEvent,
  type SerializedDeferredNodeUsageEvent,
} from './node-record-serialization';
import { outputPathsFromRootFields } from './output-ref';
import { failureSource } from './executor-shared';

/** A stored row whose data is already decoded to a record (`decodeEventData`). */
export interface NodeRecordEventEnvelope {
  workflow_run_id: string;
  step_name?: string | null;
  event_type: string;
  data?: Record<string, unknown>;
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

/** A record of a node's own execution, whose invocation lineage is readable. */
export type ReadExecutionEvent = ReadNodeRecordEvent & { metadata: NodeExecutionMetadata };

export function isExecNodeRecord(record: ReadNodeRecordEvent): boolean {
  return record.metadata
    ? record.metadata.node.kind === 'exec'
    : isPersistedExecType(record.data.type);
}

const eventDataSchema = z.record(z.string(), z.unknown());
const eventTypes = new Set<string>(NODE_STATE_EVENT_TYPES);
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
  tellOperator(
    `Some recorded model calls of run ${String(context.runId)} cannot be read and are left out.`
  );
  return result;
}

const recordUsageKeys = { tokens: ['tokens'], spend: ['spend', 'loopBaseline'] };

/** What a usage-limit wait waits for: the provider, and the credential it spent when recorded. */
export interface LimitFailure {
  provider: string;
  /** Absent on a failure recorded before nodes named their credential, or with no vendor. */
  credential?: NodeCredential;
}

/**
 * What a usage-limit wait on `nodeId` waits for, from the node's latest `node_failed` record:
 * the provider and credential a loop group or a composed fan-out recorded for the failure it
 * forwarded (`failure_provider`, `failure_credential`), else the ones the node was bound to
 * ({@link failureSource}). An aggregate's record without them, which an older version wrote or
 * whose failure named none, names no provider rather than a guessed one.
 */
export function limitFailure(
  events: ReadonlyMap<
    string,
    readonly { step_name: string | null; data: Record<string, unknown> }[]
  >,
  runId: string,
  nodeId: string
): LimitFailure | undefined {
  const data = (events.get(runId) ?? []).filter(event => event.step_name === nodeId).at(-1)?.data;
  if (data === undefined) return undefined;
  const shape = serializedNodeDataSchema.shape;
  const { failureProvider: provider, failureCredential: credential } = failureSource(
    {
      failureProvider: shape.failure_provider.safeParse(data.failure_provider).data,
      failureCredential: shape.failure_credential.safeParse(data.failure_credential).data,
    },
    {
      provider: shape.provider.safeParse(data.provider).data,
      credential: shape.binding.safeParse(data.binding).data?.credential,
    }
  );
  if (provider === undefined) return undefined;
  return credential === undefined ? { provider } : { provider, credential };
}

/**
 * What `run`'s usage-limit wait waits for, read from the store; undefined, without a read,
 * when the run sits at no usage-limit wait. The wait itself stores no provider or credential,
 * so a binary that reads it strictly still reads it: the failure record owns them.
 */
export async function readRunLimit(
  store: Pick<IWorkflowStore, 'listEventsForRuns'>,
  run: Pick<WorkflowRun, 'id' | 'status' | 'metadata'>
): Promise<LimitFailure | undefined> {
  const wait = pausedUsageLimitWait(run);
  if (wait === undefined) return undefined;
  return limitFailure(
    await store.listEventsForRuns([run.id], ['node_failed']),
    run.id,
    wait.nodeId
  );
}

/** A stored row's `data` decoded once, or why it holds no record. */
export type DecodedEventData =
  | { readable: true; data: Record<string, unknown> }
  | { readable: false; failure: 'not_json' | 'not_record'; error: Error };

/**
 * Decode a stored row's `data`: the one place that tells encoded text from a decoded value.
 * Text is what a SQL read returns (they select `data` as text) and is parsed once; anything
 * else is already decoded. A decoded value that is not a record, a JSON string included, is
 * `not_record` and is never parsed again. The errors carry no row text.
 */
export function decodeEventData(value: unknown): DecodedEventData {
  let decoded: unknown = value ?? {};
  if (typeof decoded === 'string') {
    try {
      decoded = JSON.parse(decoded);
    } catch {
      // The parser's own error is dropped: its message quotes the rejected text.
      return {
        readable: false,
        failure: 'not_json',
        error: new SyntaxError('event data is not JSON'),
      };
    }
  }
  const parsed = eventDataSchema.safeParse(decoded);
  return parsed.success
    ? { readable: true, data: parsed.data }
    : {
        readable: false,
        failure: 'not_record',
        error: new TypeError('event data is not a record'),
      };
}

/** A stored row's data as a record (`decodeEventData`); throws when it holds none. */
export function readNodeRecordData(value: unknown): Record<string, unknown> {
  const decoded = decodeEventData(value);
  if (!decoded.readable) throw decoded.error;
  return decoded.data;
}

/** Why a node-state row's data holds no record its readers can use. */
export type NodeRowFailure = 'not_json' | 'not_record' | 'invalid';

/**
 * A node-state row read by {@link readNodeRow}. A readable row carries its record, or none when
 * it is not a node record at all (no step name, or another event type). An unreadable row says
 * only which node it was for.
 */
export type NodeRowRead =
  | { readable: true; record: ReadNodeRecordEvent | undefined }
  | { readable: false; path: string; failure: NodeRowFailure };

/**
 * Warn that a stored row's data could not be read. It carries the error's name and the data's
 * length, never the data or the error's message: a parse or validation message can quote the
 * row's text, which may be a user's. The length is of the stored text: as read, or as the JSON
 * a store that hands back decoded data (the file store) holds it as.
 */
export function warnUnreadableEventData(entry: {
  errorName: string;
  runId: string;
  stepName: string | null | undefined;
  data: unknown;
}): void {
  getLog().warn(
    {
      errorName: entry.errorName,
      runId: entry.runId,
      stepName: entry.stepName,
      dataLength:
        typeof entry.data === 'string' ? entry.data.length : JSON.stringify(entry.data)?.length,
    },
    'workflow.event_data_unreadable'
  );
  tellOperator(`An event of run ${entry.runId} cannot be read and is left out.`);
}

/**
 * Read one node-state row: the one place that decides whether its data holds a record, for
 * every fold that decides a node's state or outcome: the terminal record and run views, the
 * unknown-outcome rule, the resume snapshot and usage. One row means the same thing to each.
 * (A reader that only looks one record up, such as a skip's cause or a loop's previous
 * iteration, reads it with `readNodeRecordEvent` and keeps its own handling of a row that does
 * not read.)
 *
 * Data that is not JSON, that decodes to something other than a record, or whose record fails
 * its check is unreadable, and all three get one policy. Each says only the row's type, so none
 * can show what the node did: the engine does not know whether the node's side effect happened.
 * A node whose latest row is unreadable is therefore a failure of kind `outcome_unknown` in the
 * terminal fold, whatever the row's type: nothing continues the run by itself
 * (`unknownOutcomes`), and an operator's resume by hand runs the node again. An unreadable row
 * a later readable one supersedes only marks cost partial. Telling the three apart would need a
 * reason a corrupt record differs from a corrupt document; there is none.
 *
 * Warns once each time it reads an unreadable row ({@link warnUnreadableEventData}); a reader
 * that folds a row twice passes the read on rather than reading it again.
 */
export function readNodeRow(
  runId: string,
  row: { step_name?: string | null; event_type: string; data?: unknown }
): NodeRowRead {
  const path = row.step_name;
  const eventType = NODE_STATE_EVENT_TYPES.find(type => type === row.event_type);
  if (!path || !eventType) return { readable: true, record: undefined };
  const decoded = decodeEventData(row.data);
  let failure: NodeRowFailure;
  let errorName: string;
  if (decoded.readable) {
    try {
      const envelope = { workflow_run_id: runId, step_name: path, event_type: eventType };
      return { readable: true, record: readNodeRecordEvent({ ...envelope, data: decoded.data }) };
    } catch (error) {
      // Only the name is kept: a validation message can quote the values it rejected.
      failure = 'invalid';
      errorName = error instanceof Error ? error.name : typeof error;
    }
  } else {
    failure = decoded.failure;
    errorName = decoded.error.name;
  }
  warnUnreadableEventData({ errorName, runId, stepName: path, data: row.data });
  return { readable: false, path, failure };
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
        ...(data.failure_provider !== undefined ? { failureProvider: data.failure_provider } : {}),
        ...(data.failure_credential !== undefined
          ? { failureCredential: data.failure_credential }
          : {}),
      }
    : undefined;
}

function lifecycleFor(
  eventType: NodeExecutionEventType,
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
      return point.success
        ? {
            status: 'suspended',
            point: point.data,
            ...(data.items_left !== undefined ? { itemsLeft: data.items_left } : {}),
          }
        : undefined;
    }
  }
  return eventType satisfies never;
}

/**
 * The node record in a row whose data is decoded; undefined for a row that is not a node record.
 * Throws when the record fails its check. A fold of a run's node rows reads through
 * {@link readNodeRow}, which owns what such a row means.
 */
export function readNodeRecordEvent(
  envelope: NodeRecordEventEnvelope
): ReadNodeRecordEvent | undefined {
  if (!envelope.step_name || !eventTypes.has(envelope.event_type)) return undefined;
  const eventType = envelope.event_type as SerializedNodeEvent['event_type'];
  const raw = readableRequestEvidence(envelope.data ?? {}, recordUsageKeys, {
    runId: envelope.workflow_run_id,
    path: envelope.step_name,
  });
  const data = projectSerializedData(raw);
  // A replay or retry row carries no execution of its own, so its metadata keys are never read.
  let metadata: NodeExecutionMetadata | undefined;
  if (isExecutionEvent(eventType) && metadataKeys.some(key => Object.hasOwn(raw, key))) {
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
  const raw = readableRequestEvidence(envelope.data ?? {}, recordUsageKeys, {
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
