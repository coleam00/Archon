import {
  declaredOutputPathsSchema,
  rootOutputFields,
  type DeclaredOutputPaths,
} from './output-ref';
import { z } from 'zod';
import type { TokenUsage } from '@archon/provider-contract';
import { providerFailureSchema } from '@archon/provider-contract';
import type { NodeOutput } from './schemas/workflow-run';
import { fanOutOutcomeSchema } from './schemas/fan-out-outcome';
import { nodeSkipReasonSchema, skipCauseSchema } from './schemas/node-state';
import { bodySessionCursorsSchema, namedSessionRecordSchema } from './schemas/run-wait';
import {
  childUsageSchema,
  executionBindingSchema,
  loopCheckpointSchema,
  nodeCredentialSchema,
  executionSpendSchema,
  nodeExecutionMetadataSchema,
  nodeExecutionMetadataPayloadSchema,
  nodeFailureKindSchema,
  mcpUnavailableSchema,
  skillUnavailableSchema,
  type ExecutionDiagnostics,
  type NodeCacheRecord,
  type NodeCostScope,
  composedOrigin,
  type ComposedNodeOrigin,
  type NodeDescriptor,
  type NodeExecutionRecord,
  type NodeStateRecord,
  type ExecutionOutput,
} from './schemas/node-execution';
import { executionMetadata } from './node-execution';
import { attemptSpend } from './run-budget';
import { unqualifiedResourceName } from './packaged-workflow';
import type { DagNode } from './schemas';

/** Existing flat wire keys remain readable by older binaries. */
export const serializedNodeDataSchema = z.object({
  ...nodeExecutionMetadataPayloadSchema.partial().shape,
  type: z.string().optional(),
  command: z.string().nullable().optional(),
  runtime: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  tier: executionBindingSchema.shape.tier,
  effort: executionBindingSchema.shape.effort,
  duration_ms: z.number().optional(),
  tokens: executionSpendSchema.shape.tokens.options[0].shape.value.optional(),
  cost_usd: z.number().optional(),
  /**
   * Spend a loop carried across an interactive gate an older version ran; its deferred
   * `spend` holds only newly incurred usage. Read from history only.
   */
  loopBaseline: executionSpendSchema.optional(),
  cost_partial: z.literal(true).optional(),
  stop_reason: z.string().optional(),
  num_turns: z.number().optional(),
  model_usage: z.object({ requested: z.string().optional(), resolved: z.string() }).optional(),
  error: z.string().optional(),
  exit_code: z.number().optional(),
  retryable: z.literal(false).optional(),
  failure_kind: nodeFailureKindSchema.optional(),
  provider_failure: providerFailureSchema.optional(),
  failure_provider: z.string().optional(),
  failure_credential: nodeCredentialSchema.optional(),
  reason: z.union([nodeSkipReasonSchema, z.literal('stale_dependency')]).optional(),
  cause: skipCauseSchema.optional(),
  expr: z.string().optional(),
  suspend_point: z.string().optional(),
  items_left: z.array(z.number().int().nonnegative()).optional(),
  node_output: z.string().optional(),
  node_output_truncated: z.boolean().optional(),
  node_output_original_bytes: z.number().optional(),
  node_output_spill_path: z.string().optional(),
  structured_output: z.unknown().optional(),
  declared_fields: z.array(z.string()).optional(),
  declared_output_paths: declaredOutputPathsSchema.optional(),
  prior_output: z.string().optional(),
  prior_output_truncated: z.boolean().optional(),
  prior_output_original_bytes: z.number().optional(),
  prior_output_spill_path: z.string().optional(),
  prior_structured_output: z.unknown().optional(),
  invalidating_deps: z.array(z.string()).optional(),
  /** `node_prior_cache_invalidated`: an operator's rerun asked for it. */
  requested_by: z.literal('operator').optional(),
  aggregate: z.boolean().optional(),
  iteration: z.number().optional(),
  /** `node_retry_scheduled`: the authored node id, the retry class, the one-based retry
   * attempt, the effective retry budget and the backoff before the next attempt. */
  nodeId: z.string().optional(),
  retry_class: z.string().optional(),
  retry_attempt: z.number().optional(),
  max_retries: z.number().optional(),
  delay_ms: z.number().optional(),
  /** `node_retry_scheduled` of an agent attempt: what became of the checkout (`CheckoutRecovery`).
   * Plain strings, so a binary reads a code another version wrote. */
  checkout_recovery: z
    .object({
      outcome: z.string(),
      branch: z.string().optional(),
      reason: z.string().optional(),
      detail: z.string().optional(),
    })
    .optional(),
  output_type: z.string().optional(),
  status: z.string().optional(),
  maxIterations: z.number().optional(),
  session_source_node_id: z.string().optional(),
  session_fork_requested: z.boolean().optional(),
  session_forked: z.boolean().optional(),
  session_forked_node_id: z.string().optional(),
  session_dropped_branches: z.array(z.string()).optional(),
  background_tasks_incomplete: z.array(z.string()).optional(),
  child_run_id: z.string().optional(),
  child_usage: z.array(childUsageSchema).optional(),
  blocked_on_child_run_id: z.string().optional(),
  fan_out: z.boolean().optional(),
  fan_out_outcome: fanOutOutcomeSchema.optional(),
  identity: z.string().optional(),
  ordinal: z.number().optional(),
  approval_decision: z.string().optional(),
  mcp_unavailable: mcpUnavailableSchema.optional(),
  skills_unavailable: z.array(skillUnavailableSchema).optional(),
  /** The full provider session id; only this durable row carries it. */
  session_id: z.string().optional(),
  /** `NodeExecutionRecord.sessionRecord`; with `session_id`, a named owner's whole cursor. */
  session_record: namedSessionRecordSchema.optional(),
  /** `NodeExecutionRecord.sessionExports`, keyed as the enclosing body's owner cursors are. */
  session_exports: bodySessionCursorsSchema.optional(),
  /** `NodeExecutionRecord.loopCheckpoint`; only this durable row carries it. */
  loop_checkpoint: loopCheckpointSchema.optional(),
});
export type SerializedNodeData = z.infer<typeof serializedNodeDataSchema>;

export const NODE_EXECUTION_EVENT_TYPES = {
  started: 'node_started',
  suspended: 'node_suspended',
  completed: 'node_completed',
  failed: 'node_failed',
  skipped: 'node_skipped',
} as const satisfies Record<NodeExecutionRecord['lifecycle']['status'], string>;
export type NodeExecutionEventType =
  (typeof NODE_EXECUTION_EVENT_TYPES)[keyof typeof NODE_EXECUTION_EVENT_TYPES];

/**
 * A replay row records a resume cache decision. It carries no execution of its own, so it
 * never carries invocation lineage. Key order is the order of `NODE_STATE_EVENT_TYPES`.
 */
export const NODE_REPLAY_EVENT_TYPES = {
  replayed: 'node_skipped_prior_success',
  // #2402: a cached prior success thrown away because a dependency re-executed during
  // this resume (an `always_run: true` upstream, or any dep that re-ran with fresh output).
  // `data.prior_output` is the stale cached value; `data.invalidating_deps` lists the
  // upstream node ids whose current output no longer matches the prior snapshot. An
  // operator's rerun writes it too, in the resume's claim (`resumeTransition`): that row has
  // `data.requested_by` and no `reason` or `prior_output`, and its `data.invalidating_deps` are
  // the dependencies that run again with it, none for a step the operator named. Absence
  // never implies the cache was honored: a skipped node only writes `replayed`.
  invalidated: 'node_prior_cache_invalidated',
  reset: 'node_always_run_reset',
} as const satisfies Record<NodeCacheRecord['cache']['action'], string>;
export type NodeReplayEventType =
  (typeof NODE_REPLAY_EVENT_TYPES)[keyof typeof NODE_REPLAY_EVENT_TYPES];

const nodeReplayEventTypes = new Set<string>(Object.values(NODE_REPLAY_EVENT_TYPES));
export function isReplayEvent(eventType: string): eventType is NodeReplayEventType {
  return nodeReplayEventTypes.has(eventType);
}

const nodeExecutionEventTypes = new Set<string>(Object.values(NODE_EXECUTION_EVENT_TYPES));
/** Whether a row of this type records an execution of its own, with invocation lineage. */
export function isExecutionEvent(eventType: string): eventType is NodeExecutionEventType {
  return nodeExecutionEventTypes.has(eventType);
}

/**
 * An attempt failed and the retry loop scheduled another. Neither an execution nor a
 * replay: it carries no lineage, and it leaves its node running (`nodeStateOfEvent`).
 */
export const NODE_RETRY_SCHEDULED_EVENT_TYPE = 'node_retry_scheduled';

export interface SerializedNodeEvent {
  workflow_run_id: string;
  step_name: string;
  event_type: NodeExecutionEventType | NodeReplayEventType | typeof NODE_RETRY_SCHEDULED_EVENT_TYPE;
  data: SerializedNodeData;
}

export const DEFERRED_NODE_USAGE_EVENT_TYPE = 'node_deferred_usage';
export const serializedDeferredNodeUsageDataSchema = serializedNodeDataSchema.pick({
  accounting: true,
  loopBaseline: true,
  invocation: true,
  spend: true,
  aggregate: true,
  tokens: true,
  cost_usd: true,
  child_usage: true,
});
export type SerializedDeferredNodeUsageEvent = Omit<SerializedNodeEvent, 'event_type' | 'data'> & {
  event_type: typeof DEFERRED_NODE_USAGE_EVENT_TYPE;
  data: z.infer<typeof serializedDeferredNodeUsageDataSchema>;
};

export function serializeDeferredNodeUsage(
  record: NodeExecutionRecord
): SerializedDeferredNodeUsageEvent {
  const serialized = serializeNodeStateRecord(record);
  const data = serializedDeferredNodeUsageDataSchema.parse(serialized.data);
  return {
    workflow_run_id: serialized.workflow_run_id,
    step_name: serialized.step_name,
    event_type: DEFERRED_NODE_USAGE_EVENT_TYPE,
    data,
  };
}

function outputFields(
  output: ExecutionOutput
): Pick<
  SerializedNodeData,
  | 'node_output'
  | 'node_output_truncated'
  | 'node_output_original_bytes'
  | 'node_output_spill_path'
  | 'structured_output'
  | 'declared_fields'
  | 'declared_output_paths'
> {
  return {
    node_output: output.persisted?.text ?? output.text,
    ...(output.persisted?.truncated
      ? {
          node_output_truncated: true,
          ...(output.persisted.originalBytes !== undefined
            ? { node_output_original_bytes: output.persisted.originalBytes }
            : {}),
          ...(output.persisted.spillPath !== undefined
            ? { node_output_spill_path: output.persisted.spillPath }
            : {}),
        }
      : {}),
    ...(output.structured !== undefined ? { structured_output: output.structured } : {}),
    ...(output.declaredOutputPaths !== undefined
      ? persistedOutputContract(output.declaredOutputPaths)
      : {}),
  };
}

/**
 * The persisted form of a path contract. `declared_fields` is derived and still written
 * because older binaries opening the same database read only that key.
 */
export function persistedOutputContract(
  paths: DeclaredOutputPaths
): Pick<SerializedNodeData, 'declared_fields' | 'declared_output_paths'> {
  return { declared_fields: rootOutputFields(paths), declared_output_paths: paths };
}

/**
 * Whether a node row's spend is its own, or a restatement of spend rows the same run
 * already carries. `accounting` is the seam: a `loop_group` roll-up sums its body rows, a
 * composed fan-out wrapper sums its instances, an instance terminal sums its own leaves,
 * and an amendment re-states the attempt it amends. `serializeNodeStateRecord` marks every
 * of them `aggregate: true`, and the resume fold skips a marked row because its scope's
 * own rows already carry that spend — except for a composed-instance terminal, which the
 * fold keeps as the authoritative source for its scope because its inner rows are
 * observability writes that can be missing after a crash. So the durable row, the
 * transcript, the emitter and the run-detail API all report spend on the same terms (#3508).
 * Rows written before `accounting` existed carry only the `aggregate` marker.
 * `serializeNodeOutput` is deliberately not gated: the run total is fed by exactly one
 * aggregation point, and the scope totals it reads are already this record's own.
 */
export function nodeCostScope(data: Readonly<Record<string, unknown>>): NodeCostScope {
  const accounting = nodeExecutionMetadataSchema.shape.accounting.safeParse(data.accounting);
  if (accounting.success) return accounting.data === 'node' ? 'own' : 'total';
  return data.aggregate === true ? 'total' : 'own';
}

function reportsOwnSpend(record: NodeExecutionRecord): boolean {
  return nodeCostScope(record) === 'own';
}

const persistedExecTypes = { shell: 'bash', script: 'script' } as const;
const persistedExecTypeValues = new Set<string>(Object.values(persistedExecTypes));

export function isPersistedExecType(type: string | undefined): boolean {
  return type !== undefined && persistedExecTypeValues.has(type);
}

export function serializeNodeStateRecord(record: NodeStateRecord): SerializedNodeEvent {
  const identity = { workflow_run_id: record.runId, step_name: record.path };
  if ('cache' in record) return { ...identity, ...serializeCacheDecision(record) };
  return {
    ...identity,
    event_type: NODE_EXECUTION_EVENT_TYPES[record.lifecycle.status],
    data: serializeExecutionData(record),
  };
}

type SerializedNodeEventBody = Pick<SerializedNodeEvent, 'event_type' | 'data'>;

function serializeCacheDecision({ node, cache }: NodeCacheRecord): SerializedNodeEventBody {
  switch (cache.action) {
    case 'replayed':
      return {
        event_type: NODE_REPLAY_EVENT_TYPES.replayed,
        data: { node, reason: 'prior_success', ...outputFields(cache.output) },
      };
    case 'reset':
      return {
        event_type: NODE_REPLAY_EVENT_TYPES.reset,
        data: { node, ...priorOutputFields(cache.prior) },
      };
    case 'invalidated':
      return {
        event_type: NODE_REPLAY_EVENT_TYPES.invalidated,
        data: {
          node,
          ...(cache.prior !== undefined ? priorOutputFields(cache.prior) : {}),
          ...(cache.requestedBy === undefined
            ? { reason: 'stale_dependency' as const }
            : { requested_by: cache.requestedBy }),
          invalidating_deps: cache.invalidatingDeps,
          ...(cache.prior?.structured !== undefined
            ? { prior_structured_output: cache.prior.structured }
            : {}),
        },
      };
  }
}

function priorOutputFields(output: ExecutionOutput): SerializedNodeData {
  const prior = outputFields(output);
  return {
    prior_output: prior.node_output,
    ...(prior.node_output_truncated ? { prior_output_truncated: true } : {}),
    ...(prior.node_output_original_bytes !== undefined
      ? { prior_output_original_bytes: prior.node_output_original_bytes }
      : {}),
    ...(prior.node_output_spill_path !== undefined
      ? { prior_output_spill_path: prior.node_output_spill_path }
      : {}),
  };
}

// Key order is part of the persisted bytes: a later group that repeats a key (a
// diagnostic `command`) overwrites the value in the position the first group gave it.
function serializeExecutionData(record: NodeExecutionRecord): SerializedNodeData {
  return {
    ...nodeExecutionMetadataPayloadSchema.parse(record),
    ...nodeKindFields(record.node),
    ...bindingFields(record.binding),
    ...usageFields(record),
    ...lifecycleFields(record.lifecycle),
    ...(record.output !== undefined ? outputFields(record.output) : {}),
    ...(record.diagnostics !== undefined ? diagnosticFields(record.diagnostics) : {}),
    ...(record.sessionId !== undefined ? { session_id: record.sessionId } : {}),
    ...(record.sessionRecord !== undefined ? { session_record: record.sessionRecord } : {}),
    ...(record.sessionExports !== undefined ? { session_exports: record.sessionExports } : {}),
    ...(record.loopCheckpoint !== undefined ? { loop_checkpoint: record.loopCheckpoint } : {}),
  };
}

function nodeKindFields(node: NodeDescriptor): SerializedNodeData {
  switch (node.kind) {
    case 'agent':
      return {
        type: node.kind,
        command: node.source.kind === 'command' ? node.source.name : null,
      };
    case 'loop':
      return { type: node.kind, command: node.command ?? null };
    case 'exec':
      return node.runtime === 'sh'
        ? { type: persistedExecTypes.shell }
        : { type: persistedExecTypes.script, runtime: node.runtime };
    default:
      return { type: node.kind };
  }
}

function bindingFields(binding: NodeExecutionRecord['binding']) {
  return {
    ...(binding.provider !== undefined ? { provider: binding.provider } : {}),
    ...(binding.model?.requested !== undefined ? { model: binding.model.requested } : {}),
    ...(binding.tier !== undefined ? { tier: binding.tier } : {}),
    ...(binding.effort !== undefined ? { effort: binding.effort } : {}),
  };
}

function usageFields(record: NodeExecutionRecord): SerializedNodeData {
  const { node, binding, timing, spend } = record;
  return {
    ...(timing.durationMs !== undefined ? { duration_ms: timing.durationMs } : {}),
    ...(spend.tokens.source === 'provider' && node.kind !== 'loop_group'
      ? { tokens: spend.tokens.value }
      : {}),
    ...(spend.costUsd.source === 'provider' ? { cost_usd: spend.costUsd.value } : {}),
    ...(spend.stopReason.source === 'provider' ? { stop_reason: spend.stopReason.value } : {}),
    ...(spend.numTurns.source === 'provider' ? { num_turns: spend.numTurns.value } : {}),
    ...(binding.model?.resolved.source === 'provider'
      ? {
          model_usage: {
            requested: binding.model.requested,
            resolved: binding.model.resolved.value,
          },
        }
      : {}),
    ...(!reportsOwnSpend(record) ? { aggregate: true } : {}),
  };
}

function lifecycleFields(lifecycle: NodeExecutionRecord['lifecycle']): SerializedNodeData {
  switch (lifecycle.status) {
    case 'failed':
      return {
        error: lifecycle.error,
        ...(lifecycle.exitCode !== undefined ? { exit_code: lifecycle.exitCode } : {}),
        ...(lifecycle.retryable === false ? { retryable: false as const } : {}),
        ...(lifecycle.failureKind !== undefined ? { failure_kind: lifecycle.failureKind } : {}),
        ...(lifecycle.providerFailure !== undefined
          ? { provider_failure: lifecycle.providerFailure }
          : {}),
        ...(lifecycle.failureProvider !== undefined
          ? { failure_provider: lifecycle.failureProvider }
          : {}),
        ...(lifecycle.failureCredential !== undefined
          ? { failure_credential: lifecycle.failureCredential }
          : {}),
      };
    case 'skipped':
      return { reason: lifecycle.reason, cause: lifecycle.cause };
    case 'suspended':
      return {
        suspend_point: lifecycle.point,
        ...(lifecycle.itemsLeft !== undefined ? { items_left: lifecycle.itemsLeft } : {}),
      };
    case 'started':
    case 'completed':
      return {};
  }
}

function diagnosticFields(d: ExecutionDiagnostics): SerializedNodeData {
  return {
    ...loopDiagnosticFields(d),
    ...sessionDiagnosticFields(d),
    ...childRunDiagnosticFields(d),
    ...(d.approvalDecision !== undefined ? { approval_decision: d.approvalDecision } : {}),
    ...(d.expr !== undefined ? { expr: d.expr } : {}),
    ...(d.mcpUnavailable !== undefined ? { mcp_unavailable: d.mcpUnavailable } : {}),
    ...(d.skillsUnavailable !== undefined ? { skills_unavailable: d.skillsUnavailable } : {}),
  };
}

function loopDiagnosticFields(d: ExecutionDiagnostics): SerializedNodeData {
  return {
    ...(d.iteration !== undefined ? { iteration: d.iteration } : {}),
    ...(d.command !== undefined ? { command: d.command } : {}),
    ...(d.outputType !== undefined ? { output_type: d.outputType } : {}),
    ...(d.status !== undefined ? { status: d.status } : {}),
    ...(d.maxIterations !== undefined ? { maxIterations: d.maxIterations } : {}),
  };
}

function sessionDiagnosticFields(d: ExecutionDiagnostics): SerializedNodeData {
  return {
    ...(d.sessionSourceNodeId !== undefined
      ? { session_source_node_id: d.sessionSourceNodeId }
      : {}),
    ...(d.sessionForkRequested !== undefined
      ? { session_fork_requested: d.sessionForkRequested }
      : {}),
    ...(d.sessionForked !== undefined ? { session_forked: d.sessionForked } : {}),
    ...(d.sessionForkedNodeId !== undefined
      ? { session_forked_node_id: d.sessionForkedNodeId }
      : {}),
    ...(d.sessionDroppedBranches !== undefined
      ? { session_dropped_branches: d.sessionDroppedBranches }
      : {}),
    ...(d.backgroundTasksIncomplete !== undefined
      ? { background_tasks_incomplete: d.backgroundTasksIncomplete }
      : {}),
  };
}

function childRunDiagnosticFields(d: ExecutionDiagnostics): SerializedNodeData {
  return {
    ...(d.childUsage !== undefined ? { child_usage: d.childUsage } : {}),
    ...(d.childRunId !== undefined ? { child_run_id: d.childRunId } : {}),
    ...(d.blockedOnChildRunId !== undefined
      ? { blocked_on_child_run_id: d.blockedOnChildRunId }
      : {}),
    ...(d.fanOut !== undefined ? { fan_out: d.fanOut } : {}),
    ...(d.fanOutOutcome !== undefined ? { fan_out_outcome: d.fanOutOutcome } : {}),
    ...(d.identity !== undefined ? { identity: d.identity } : {}),
    ...(d.ordinal !== undefined ? { ordinal: d.ordinal } : {}),
  };
}

export type NodeExecutionResult = NodeOutput & {
  costUsd?: number;
  costPartial?: boolean;
  tokens?: TokenUsage;
  tokensUnknown?: boolean;
  loopIterations?: number;
};

export function serializeNodeOutput(
  record: NodeExecutionRecord,
  continuation: { resumed?: boolean } = {}
): NodeExecutionResult {
  const common = nodeOutputFields(record);
  const session = record.sessionId !== undefined ? { sessionId: record.sessionId } : {};
  const lifecycle = record.lifecycle;
  switch (lifecycle.status) {
    case 'failed':
      return {
        ...common,
        state: 'failed',
        error: lifecycle.error,
        ...(lifecycle.retryable === false ? { retryable: false } : {}),
        ...(lifecycle.failureKind !== undefined ? { failureKind: lifecycle.failureKind } : {}),
        ...(lifecycle.providerFailure !== undefined
          ? { providerFailure: lifecycle.providerFailure }
          : {}),
      };
    case 'skipped':
      return { ...common, state: 'skipped', cause: lifecycle.cause };
    case 'completed':
      return { ...common, ...session, ...continuation, state: 'completed' };
    case 'started':
    case 'suspended':
      return { ...common, ...session, ...continuation, state: 'running' };
  }
}

function nodeOutputFields(record: NodeExecutionRecord) {
  return {
    output: record.output?.text ?? '',
    ...(record.output?.structured !== undefined
      ? { structuredOutput: record.output.structured }
      : {}),
    ...(record.output?.declaredOutputPaths !== undefined
      ? { declaredOutputPaths: record.output.declaredOutputPaths }
      : {}),
    ...(record.spend.tokens.source === 'provider' ? { tokens: record.spend.tokens.value } : {}),
    ...(record.spend.tokens.source === 'unavailable' && record.spend.tokens.reason === 'incomplete'
      ? { tokensUnknown: true }
      : {}),
    ...(record.spend.costUsd.source === 'provider' ? { costUsd: record.spend.costUsd.value } : {}),
    ...(attemptSpend(record).kind === 'unavailable' ? { costPartial: true } : {}),
    ...(record.diagnostics?.loopIterations !== undefined
      ? { loopIterations: record.diagnostics.loopIterations }
      : {}),
    execution: executionMetadata(record),
  };
}

/**
 * The label progress surfaces show for a node: the command name for a command node, else
 * the node id. A packaged command's internal reference is reduced to its bare name; the
 * qualified reference stays in persisted `data.command` and transcript content.
 */
export function nodeDisplayName(node: NodeDescriptor | DagNode): string {
  if (node.kind !== 'agent' || node.source.kind !== 'command') return node.id;
  return unqualifiedResourceName(node.source.name);
}

/** The `composed` key an included node's event carries next to its name; nothing for the
 * run's own nodes, so their events keep their shape. */
export function withComposedOrigin(node: NodeDescriptor): { composed?: ComposedNodeOrigin } {
  const composed = composedOrigin(node);
  return composed !== undefined ? { composed } : {};
}

export function serializeNodeTranscript(
  record: NodeStateRecord
): Omit<import('./logger').WorkflowEvent, 'ts' | 'workflow_id'> | undefined {
  if ('cache' in record)
    return record.cache.action === 'replayed'
      ? { type: 'node_skipped', step: record.node.id, content: 'prior_success' }
      : undefined;
  const lifecycle = record.lifecycle;
  const execution = executionMetadata(record);
  const base = { step: record.node.id, execution };
  const usage = transcriptUsage(record);
  const content = transcriptNodeContent(record.node);
  const fanOutOutcome = record.diagnostics?.fanOutOutcome;
  const fanOut = fanOutOutcome !== undefined ? { fan_out_outcome: fanOutOutcome } : {};
  switch (lifecycle.status) {
    case 'started':
      return { ...base, type: 'node_start', content };
    case 'completed':
      return {
        ...base,
        ...usage,
        ...fanOut,
        type: 'node_complete',
        content,
        ...(record.timing.durationMs !== undefined
          ? { duration_ms: record.timing.durationMs }
          : {}),
      };
    case 'failed':
      return { ...base, ...usage, ...fanOut, type: 'node_error', error: lifecycle.error };
    case 'skipped':
      return { ...base, type: 'node_skipped', content: lifecycle.reason, cause: lifecycle.cause };
    case 'suspended':
      return { ...base, type: 'node_suspended', content: lifecycle.point };
  }
}

function transcriptUsage(record: NodeExecutionRecord) {
  return reportsOwnSpend(record)
    ? {
        ...(record.spend.tokens.source === 'provider' ? { tokens: record.spend.tokens.value } : {}),
        ...(record.spend.costUsd.source === 'provider'
          ? { cost_usd: record.spend.costUsd.value }
          : {}),
      }
    : {};
}

function transcriptNodeContent(node: NodeExecutionRecord['node']): string {
  if (node.kind === 'agent') {
    return node.source.kind === 'command' ? node.source.name : '<inline>';
  }
  if (node.kind === 'exec') return node.runtime === 'sh' ? '<bash>' : '<script>';
  return `<${node.kind}>`;
}

export function serializeNodeEmitter(
  record: NodeStateRecord
): import('./event-emitter').WorkflowEmitterEvent | undefined {
  const base = {
    runId: record.runId,
    nodeId: record.node.id,
    nodeName: nodeDisplayName(record.node),
    ...withComposedOrigin(record.node),
  };
  if ('cache' in record)
    return record.cache.action === 'replayed'
      ? { ...base, type: 'node_skipped_prior_success' }
      : undefined;
  const lifecycle = record.lifecycle;
  const execution = executionMetadata(record);
  switch (lifecycle.status) {
    case 'started':
      return {
        ...base,
        execution,
        type: 'node_started',
        ...bindingFields(record.binding),
      };
    case 'completed':
      return {
        ...base,
        execution,
        type: 'node_completed',
        ...emitterCompletion(record),
      };
    case 'failed':
      return { ...base, execution, type: 'node_failed', error: lifecycle.error };
    case 'skipped':
      return lifecycle.reason === 'prior_success'
        ? { ...base, type: 'node_skipped_prior_success' }
        : {
            ...base,
            execution,
            type: 'node_skipped',
            reason: lifecycle.reason,
            cause: lifecycle.cause,
          };
    case 'suspended':
      return { ...base, execution, type: 'node_suspended' };
  }
}

function emitterCompletion(record: NodeExecutionRecord) {
  return {
    ...(record.timing.durationMs !== undefined ? { duration: record.timing.durationMs } : {}),
    ...(reportsOwnSpend(record) && record.spend.costUsd.source === 'provider'
      ? { costUsd: record.spend.costUsd.value }
      : {}),
    ...(record.spend.stopReason.source === 'provider'
      ? { stopReason: record.spend.stopReason.value }
      : {}),
    ...(record.spend.numTurns.source === 'provider'
      ? { numTurns: record.spend.numTurns.value }
      : {}),
  };
}
