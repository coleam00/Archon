/**
 * Run event stream primitives rendered in the run detail page.
 *
 * These are the client-side model — normalized from server workflow_events
 * rows AND from SSE events. The shape is deliberately flatter than the raw
 * event schema so RunStream rendering can switch on `kind` only.
 */

import type { components } from '../../../lib/api.generated';

interface RunEventBase {
  id: string;
  runId: string;
  timestamp: string;
  nodeId: string | null;
}

export interface TextEvent extends RunEventBase {
  kind: 'text';
  content: string;
}

export interface ToolCallEvent extends RunEventBase {
  kind: 'tool_call';
  tool: string;
  argsSummary: string;
  args: unknown;
  result: { ok: true; durationMs: number } | { ok: false; message: string } | null;
}

export interface ArtifactEvent extends RunEventBase {
  kind: 'artifact';
  artifactType: string;
  label: string;
  url: string | null;
  path: string | null;
}

/**
 * A provider's figure: the value, `not_reported` when a completed step's record says the provider
 * gave none, or null when there is nothing to say (no model ran, the step has not completed, or
 * an older row did not record why the value is missing).
 */
export type Reported<T> = T | 'not_reported' | null;

/** What an agent step ran on, as the engine recorded it for one attempt. */
export interface StepBinding {
  provider: string;
  /** The requested model; absent when the step left it to the provider's default. */
  model?: string;
  tier?: string;
  /** Absent when the step set none. The record has no "not reported" for it. */
  effort?: string;
  /** The model the provider says answered. */
  resolvedModel: Reported<string>;
}

export interface NodeTransitionEvent extends RunEventBase {
  kind: 'node_transition';
  nodeName: string;
  transition: 'started' | 'completed' | 'failed' | 'skipped';
  durationMs: number | null;
  /** Only populated for `skipped` — the server's skip reason (e.g. `when_condition`, `trigger_rule`, `prior_success`). */
  skipReason: string | null;
  /** Only populated for `skipped` — the evaluated expression that gated it. */
  skipExpr: string | null;
  /** Null for a step that ran no model. */
  binding: StepBinding | null;
  /**
   * Completion enrichment from the persisted row. `foldNodeRuns` copies it from the
   * latest `completed` transition only when the engine's node state is `completed`.
   */
  costUsd: Reported<number>;
  costPartial: boolean;
  /** The server's scope for `costUsd`; null when the row carries no cost. */
  costScope: CostScope | null;
  stopReason: string | null;
  numTurns: Reported<number>;
  tokens: Reported<TokenUsage>;
  /**
   * A `bash:` or `script:` node's stdout, from its `completed` row. Null for every other
   * node kind: an AI node's output is already in the stream as the agent's messages.
   */
  output: NodeOutput | null;
  /** Only populated for `completed`: the node's typed result (`structured_output`); null when it has none. */
  structuredOutput: unknown;
  /** Only populated for `failed`: the engine's error for the node. */
  error: string | null;
  /**
   * Only populated for `failed`: the failure kind the engine recorded (e.g. `schema_unmet`),
   * the name a `retry.on_error` policy targets. Null on rows written without one.
   */
  failureKind: string | null;
}

/** A node's recorded stdout; `truncated` when the engine stored only the head of it. */
export interface NodeOutput {
  text: string;
  truncated: boolean;
}

/**
 * What a node row's `cost_usd` measures. `own` is the node's own spend; `total` is a
 * restatement of spend other rows of the same run already carry (a `loop_group` roll-up,
 * a composed fan-out wrapper or instance terminal, a retry amendment). Summing only `own`
 * costs lands on the run total. The server decides it by the engine's rule.
 */
export type CostScope = NonNullable<RawWorkflowEvent['cost_scope']>;

export interface ApprovalEvent extends RunEventBase {
  kind: 'approval';
  prompt: string;
  resolution:
    | { kind: 'approved'; at: string; comment: string | null }
    | { kind: 'rejected'; at: string; reason: string }
    | null;
}

/**
 * Workflow-lifecycle events: `workflow_started`, `workflow_completed`,
 * `workflow_failed`, and any other framework-level signals worth surfacing
 * behind the "System" toggle. These don't belong in the user/agent thread
 * but are useful when diagnosing a run.
 */
export interface SystemEvent extends RunEventBase {
  kind: 'system';
  label: string;
  detail: string;
}

/**
 * A node's provider attempt waited for a slot under the provider's concurrency cap (`waiting`),
 * or took one (`admitted`): a `provider_slot_wait` row. The log shows it as a line, and
 * `foldNodeRuns` reads it so a waiting node's row says so.
 */
export interface SlotWaitEvent extends RunEventBase {
  kind: 'slot_wait';
  state: 'waiting' | 'admitted';
  provider: string;
  capacity: number | null;
}

/** The line a slot wait reads as in the log. */
export function slotWaitText(event: SlotWaitEvent): string {
  return event.state === 'admitted'
    ? `Took a ${event.provider} slot`
    : `Waiting for a ${event.provider} slot${event.capacity !== null ? ` (cap ${String(event.capacity)})` : ''}`;
}

export type RunEvent =
  | TextEvent
  | SlotWaitEvent
  | ToolCallEvent
  | ArtifactEvent
  | NodeTransitionEvent
  | ApprovalEvent
  | SystemEvent;

type RawWorkflowEvent = components['schemas']['WorkflowEvent'];
type WorkflowEventType = components['schemas']['WorkflowEventType'];

function isWorkflowEventType(eventType: string): eventType is WorkflowEventType {
  return Object.hasOwn(EVENT_MAPPERS, eventType);
}

type Execution = NonNullable<components['schemas']['DagNodeSseEvent']['execution']>;
export type TokenUsage = Pick<
  Extract<Execution['spend']['tokens'], { source: 'provider' }>['value'],
  'input' | 'output'
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readTokens(value: unknown): TokenUsage | null {
  if (!isRecord(value)) return null;
  const input = readNumberOrNull(value, 'input');
  const output = readNumberOrNull(value, 'output');
  return input === null || output === null ? null : { input, output };
}

function readString(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === 'string' ? v : '';
}

function readStringOrNull(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key];
  return typeof v === 'string' ? v : null;
}

function readNumberOrNull(obj: Record<string, unknown>, key: string): number | null {
  const v = obj[key];
  return typeof v === 'number' ? v : null;
}

/**
 * A value the engine writes flat on the row beside its measurement. Only the measurement says the
 * provider gave none: a `loop_group` leaves out its reported tokens, and an old row has no
 * measurement. A step's start records one too, before the provider could answer.
 */
function readReported<T>(
  transition: NodeTransitionEvent['transition'],
  value: T | null,
  measurement: unknown
): Reported<T> {
  if (value !== null) return value;
  return transition === 'completed' &&
    isRecord(measurement) &&
    measurement.source === 'unavailable' &&
    measurement.reason !== 'not_applicable'
    ? 'not_reported'
    : null;
}

function readBinding(
  data: Record<string, unknown>,
  transition: NodeTransitionEvent['transition']
): StepBinding | null {
  const provider = readStringOrNull(data, 'provider');
  if (provider === null) return null;
  const usage = isRecord(data.model_usage) ? data.model_usage : {};
  const binding = isRecord(data.binding) ? data.binding : {};
  const model = isRecord(binding.model) ? binding.model : {};
  return {
    provider,
    model: readStringOrNull(data, 'model') ?? undefined,
    tier: readStringOrNull(data, 'tier') ?? undefined,
    effort: readStringOrNull(data, 'effort') ?? undefined,
    resolvedModel: readReported(transition, readStringOrNull(usage, 'resolved'), model.resolved),
  };
}

type EventBase = Pick<RunEventBase, 'id' | 'runId' | 'timestamp' | 'nodeId'>;
type EventData = RawWorkflowEvent['data'];
type EventMapper = (raw: RawWorkflowEvent, base: EventBase) => RunEvent;

function systemEvent(base: EventBase, label: string, detail: string): SystemEvent {
  return { ...base, kind: 'system', label, detail };
}

function textEvent(base: EventBase, content: string): TextEvent {
  return { ...base, kind: 'text', content };
}

function toNodeTransition(
  raw: RawWorkflowEvent,
  base: EventBase,
  transition: NodeTransitionEvent['transition']
): NodeTransitionEvent {
  const data = raw.data;
  const spend = isRecord(data.spend) ? data.spend : {};
  return {
    ...base,
    kind: 'node_transition',
    nodeName: readString(data, 'name') || (raw.step_name ?? ''),
    transition,
    // Server persists `duration_ms` (NOT `duration`); reading the wrong key here
    // left every node duration null in the UI.
    durationMs: readNumberOrNull(data, 'duration_ms'),
    skipReason: transition === 'skipped' ? readStringOrNull(data, 'reason') : null,
    skipExpr: transition === 'skipped' ? readStringOrNull(data, 'expr') : null,
    binding: readBinding(data, transition),
    costUsd: readReported(transition, readNumberOrNull(data, 'cost_usd'), spend.costUsd),
    costPartial:
      data.cost_partial === true || (isRecord(spend.costUsd) && spend.costUsd.partial === true),
    costScope: raw.cost_scope ?? null,
    stopReason: readStringOrNull(data, 'stop_reason'),
    numTurns: readReported(transition, readNumberOrNull(data, 'num_turns'), spend.numTurns),
    tokens: readReported(transition, readTokens(data.tokens), spend.tokens),
    output: transition === 'completed' ? readExecOutput(data) : null,
    structuredOutput: transition === 'completed' ? (data.structured_output ?? null) : null,
    error: transition === 'failed' ? readStringOrNull(data, 'error') : null,
    failureKind: transition === 'failed' ? readStringOrNull(data, 'failure_kind') : null,
  };
}

const EXEC_NODE_TYPES = new Set(['bash', 'script']);

function readExecOutput(data: EventData): NodeOutput | null {
  if (!EXEC_NODE_TYPES.has(readString(data, 'type'))) return null;
  const text = readString(data, 'node_output');
  return text === '' ? null : { text, truncated: data.node_output_truncated === true };
}

function integrationErrorMessage(result: unknown): string {
  const error = isRecord(result) && 'error' in result ? result.error : null;
  return isRecord(error) && typeof error.message === 'string'
    ? error.message
    : 'Integration operation failed';
}

function toIntegrationToolCall(raw: RawWorkflowEvent, base: EventBase): ToolCallEvent {
  const data = raw.data;
  const result = data.result;
  const ok = isRecord(result) && result.ok === true;
  // A refused attempt the forge host waits out before resending the same operation.
  const resendAt = isRecord(data.limitWait) ? readStringOrNull(data.limitWait, 'until') : null;
  return {
    ...base,
    kind: 'tool_call',
    tool: `${readString(data, 'integration')}.${readString(data, 'operation')}`,
    argsSummary: JSON.stringify(data.target ?? null),
    args: {
      operationId: data.operationId,
      target: data.target,
      plugin: data.plugin,
      result,
      ...(resendAt ? { limitWait: data.limitWait } : {}),
    },
    result: ok
      ? { ok: true, durationMs: readNumberOrNull(data, 'durationMs') ?? 0 }
      : {
          ok: false,
          message: resendAt
            ? `Rate limited; the host resends at ${resendAt}`
            : integrationErrorMessage(result),
        },
  };
}

function toArtifact(raw: RawWorkflowEvent, base: EventBase): ArtifactEvent {
  const data = raw.data;
  return {
    ...base,
    kind: 'artifact',
    artifactType: readString(data, 'artifactType'),
    label: readString(data, 'label'),
    url: readStringOrNull(data, 'url'),
    path: readStringOrNull(data, 'path'),
  };
}

// Versions before 0.20 wrote two rows around an approval gate, which 0.20 removed:
// `approval_requested` (carries the prompt in `message`) and `approval_received`
// (carries the outcome in `decision` + `comment`/`reason`). They stay in the stored
// history of older runs, so they are still classified. The prompt does NOT ride the
// received row; a renderer would pair the two by nodeId. (Nothing renders `approval`
// events in the run stream, so this is correctness of classification, not display.)
function toApprovalRequest(raw: RawWorkflowEvent, base: EventBase): ApprovalEvent {
  return { ...base, kind: 'approval', prompt: readString(raw.data, 'message'), resolution: null };
}

function approvalResolution(raw: RawWorkflowEvent): ApprovalEvent['resolution'] {
  const data = raw.data;
  // Match the decision explicitly. An unknown/missing value must NOT default to
  // "approved" (that would silently render a rejected gate as approved — the exact
  // silent-mismatch class this normalizer exists to prevent); leave it unresolved.
  switch (readString(data, 'decision')) {
    case 'approved':
      return { kind: 'approved', at: raw.created_at, comment: readStringOrNull(data, 'comment') };
    case 'rejected':
      return { kind: 'rejected', at: raw.created_at, reason: readString(data, 'reason') };
    default:
      return null;
  }
}

function toApprovalReceived(raw: RawWorkflowEvent, base: EventBase): ApprovalEvent {
  return { ...base, kind: 'approval', prompt: '', resolution: approvalResolution(raw) };
}

function workflowLifecycle(label: (data: EventData) => string): EventMapper {
  return (raw, base) => {
    const data = raw.data;
    const detail =
      readString(data, 'name') ||
      readString(data, 'workflow') ||
      readString(data, 'message') ||
      readString(data, 'error');
    return systemEvent(base, label(data), detail);
  };
}

function containerIdDetail(data: EventData): string {
  return readString(data, 'containerId').slice(0, 12);
}

// Container isolation lifecycle (folder-project container runs). Persisted with
// DB-side names, NOT the emitter's `container_lifecycle` type — this normalizer
// reads DB rows. Surfaced behind the System toggle. created/destroyed bracket the
// run; stopped/resumed bracket a suspend across a pause; writeback_* track the
// write-back gate.
function containerEvent(label: string, detail = containerIdDetail): EventMapper {
  return (raw, base) => systemEvent(base, label, detail(raw.data));
}

function writebackAppliedDetail(data: EventData): string {
  const filesApplied = readNumberOrNull(data, 'files_applied') ?? 0;
  const filesDeleted = readNumberOrNull(data, 'files_deleted') ?? 0;
  return `${filesApplied} written, ${filesDeleted} deleted`;
}

function writebackRequestedDetail(data: EventData): string {
  const totalCount = readNumberOrNull(data, 'total_count');
  return totalCount !== null ? `${totalCount} file(s) changed` : '';
}

function toCleanupWarning(raw: RawWorkflowEvent, base: EventBase): TextEvent {
  const warnings = raw.data.warnings;
  if (
    !Array.isArray(warnings) ||
    warnings.length === 0 ||
    !warnings.every(warning => typeof warning === 'string')
  ) {
    return textEvent(
      base,
      `Invalid ${raw.event_type} payload: expected a nonempty string array in warnings. Inspect the stored run event before removing its checkout.`
    );
  }
  return textEvent(base, warningText(warnings, '⚠️ Workflow cleanup warnings'));
}

/** Unmapped events: their text when they carry one, otherwise the raw payload behind the System toggle. */
function toFallback(raw: RawWorkflowEvent, base: EventBase): RunEvent {
  const data = raw.data;
  const content = readString(data, 'text') || readString(data, 'message');
  if (content) return textEvent(base, content);
  return systemEvent(base, raw.event_type, JSON.stringify(data).slice(0, 200));
}

/** A node event's UI transition. Both skip variants collapse to `skipped`. */
function nodeTransition(transition: NodeTransitionEvent['transition']): EventMapper {
  return (raw, base): RunEvent => toNodeTransition(raw, base, transition);
}

/**
 * One mapper per event type the engine writes. Keyed by the API's closed list, so an event
 * type the engine adds fails the type-check here until it is mapped; `toFallback` shows the
 * row as it is behind the System toggle.
 */
const EVENT_MAPPERS = {
  node_started: nodeTransition('started'),
  node_completed: nodeTransition('completed'),
  node_failed: nodeTransition('failed'),
  node_skipped: nodeTransition('skipped'),
  // Emitted on resume for a node that already completed.
  node_skipped_prior_success: nodeTransition('skipped'),
  integration_operation: toIntegrationToolCall,
  workflow_artifact: toArtifact,
  approval_requested: toApprovalRequest,
  approval_received: toApprovalReceived,
  attention_notice_sent: (raw, base): RunEvent =>
    systemEvent(
      base,
      raw.data.baseline === true && raw.data.delivered !== true
        ? 'Attention baseline recorded'
        : 'Attention notice sent',
      readString(raw.data, 'destination')
    ),
  pause_notice_undelivered: (raw, base): RunEvent =>
    systemEvent(
      base,
      'Pause notice not delivered; the run is still waiting',
      readString(raw.data, 'platform')
    ),
  // The answer a person or agent gave to an attention wait. Rendered as `text`, NOT
  // `system`: it is what the run continued on, and the fallback shows it as raw JSON.
  wait_answered: toWaitAnswer,
  workflow_started: workflowLifecycle(() => 'Workflow started'),
  workflow_completed: workflowLifecycle(() => 'Workflow completed'),
  workflow_failed: workflowLifecycle(() => 'Workflow failed'),
  workflow_resumed: workflowLifecycle(data =>
    readString(data, 'error') ? 'Workflow resumed (prior error cleared)' : 'Workflow resumed'
  ),
  operator_paused: workflowLifecycle(() => 'Paused by an operator'),
  container_created: containerEvent('Container created'),
  container_stopped: containerEvent('Container stopped (paused)'),
  container_resumed: containerEvent('Container resumed'),
  container_destroyed: containerEvent('Container removed'),
  writeback_requested: containerEvent('Write-back requested', writebackRequestedDetail),
  writeback_applied: containerEvent('Changes applied to live folder', writebackAppliedDetail),
  writeback_discarded: containerEvent('Changes discarded'),
  workflow_cleanup_warning: toCleanupWarning,
  workflow_cancelled: (raw, base): RunEvent =>
    raw.data.warnings !== undefined ? toCleanupWarning(raw, base) : toFallback(raw, base),
  // Keys the engine dropped from this run's YAML (#2213). Mapped explicitly —
  // the fallback would render the raw `{"warnings":[…]}` payload. Rendered as
  // `text`, NOT `system`: system rows sit behind the System toggle (off by
  // default), and a silently dropped `interactive:` gate is exactly what the
  // author needs to see without opting in.
  workflow_parse_warnings: (raw, base): RunEvent =>
    textEvent(
      base,
      warningText(raw.data.warnings, '⚠️ This workflow declares keys the engine ignores')
    ),
  // Deprecated bundled default (#2781). Mapped explicitly — the fallback would
  // render the raw `{"workflowName":…,"notice":…}` payload, truncating away the
  // escape-hatch sentence. Rendered as `text`, NOT `system`: the notice tells the
  // user what to do (copy the workflow file out of the pack) and must be visible
  // without opting into the System toggle.
  workflow_deprecation_notice: (raw, base): RunEvent =>
    textEvent(base, readString(raw.data, 'notice') || '⚠️ This workflow is deprecated.'),
  // A credential check at run start could not decide and the run started anyway (#5185).
  // Rendered as `text`, NOT `system`: it explains a first-node `auth` failure.
  credential_check_inconclusive: toCredentialWarning,
  // A model listing at run start could not be read, so efforts went unchecked (#7550).
  // Rendered as `text`: it explains a later vendor refusal of an effort.
  model_effort_check_inconclusive: toModelListingWarning,
  // Which credential each provider of the run spends (#7822). Rendered as `text`: it
  // answers which account a run billed without opening the System toggle.
  run_credential_sources: toCredentialSources,
  // Shown as stored, behind the System toggle.
  run_attention_changed: toFallback,
  workflow_unpaused: toFallback,
  'workflow.run_adopted': toFallback,
  'workflow.checkout_shared': toFallback,
  node_suspended: toFallback,
  node_prior_cache_invalidated: toFallback,
  node_always_run_reset: toFallback,
  worktree_setup_started: toFallback,
  worktree_setup_completed: toFallback,
  worktree_setup_failed: toFallback,
  node_deferred_usage: toFallback,
  run_budget_work_unit: toFallback,
  node_retry_scheduled: toFallback,
  script_tool_call: toFallback,
  loop_iteration_started: toFallback,
  loop_iteration_completed: toFallback,
  loop_iteration_failed: toFallback,
  provider_event: toFallback,
  ralph_story_started: toFallback,
  ralph_story_completed: toFallback,
  wait_started: toFallback,
  wait_continued: toFallback,
  wait_signaled: toFallback,
  attention_labeled: toFallback,
  ask_answered: toFallback,
  ask_withdrawn: toFallback,
  asks_settled: toFallback,
  wait_completed: toFallback,
  wait_expired: toFallback,
  quota_resume_scheduled: toFallback,
  quota_resume_triggered: toFallback,
  quota_resume_exhausted: toFallback,
  quota_resume_skipped: toFallback,
  source_released: toFallback,
  item_merge_observed: toFallback,
  node_session_resumed: toFallback,
  node_session_not_continued: toFallback,
  evidence_validation_failed: toFallback,
  run_budget_refused: toFallback,
  workflow_notice: toFallback,
  stall_message: toFallback,
  fan_out_instances: toFallback,
  provider_slot_wait: toSlotWait,
} satisfies Record<WorkflowEventType, EventMapper>;

function toWaitAnswer(raw: RawWorkflowEvent, base: EventBase): RunEvent {
  const answer = isRecord(raw.data.answer) ? raw.data.answer : {};
  const decisions = Array.isArray(answer.decisions)
    ? answer.decisions.filter((id): id is string => typeof id === 'string')
    : [];
  const chosen = [readString(answer, 'decision'), ...decisions].filter(id => id !== '');
  const text = readString(answer, 'text');
  const via = readString(raw.data, 'via');
  return textEvent(
    base,
    `Answered${via ? ` via ${via}` : ''}${chosen.length > 0 ? `: ${chosen.join(', ')}` : ''}${text ? `\n${text}` : ''}`
  );
}

/** A node's wait for a provider slot under the provider's concurrency cap, and its end. */
function toSlotWait(raw: RawWorkflowEvent, base: EventBase): RunEvent {
  const state = readString(raw.data, 'state');
  // A state a newer engine added is shown as it is, behind the System toggle.
  if (state !== 'waiting' && state !== 'admitted')
    return systemEvent(base, raw.event_type, JSON.stringify(raw.data).slice(0, 200));
  return {
    ...base,
    kind: 'slot_wait',
    state,
    provider: readString(raw.data, 'provider'),
    capacity: readNumberOrNull(raw.data, 'capacity'),
  };
}

/** One provider's credential, as `run_credential_sources` records it. */
function credentialSourceText(entry: Record<string, unknown>): string {
  const vendor = readString(entry, 'vendor');
  const who = `${readString(entry, 'provider')}${vendor ? ` (${vendor})` : ''}`;
  if (readString(entry, 'source') === 'native') return `${who} uses this host's login`;
  const scope = readString(entry, 'scope') === 'project' ? 'project default' : 'install default';
  return `${who} spends '${readString(entry, 'name')}' (${scope})`;
}

function toCredentialSources(raw: RawWorkflowEvent, base: EventBase): RunEvent {
  const entries = Array.isArray(raw.data.credentials) ? raw.data.credentials.filter(isRecord) : [];
  return textEvent(base, `Credentials: ${entries.map(credentialSourceText).join('; ')}`);
}

function toCredentialWarning(raw: RawWorkflowEvent, base: EventBase): RunEvent {
  const vendor = readString(raw.data, 'vendor');
  const evidence = readString(raw.data, 'evidence');
  return textEvent(
    base,
    `⚠️ Could not verify the credential for provider '${readString(raw.data, 'provider')}'${vendor ? ` (vendor '${vendor}')` : ''}${evidence ? `: ${evidence}` : ''}. The run started; a bad credential fails its first AI node.`
  );
}

function toModelListingWarning(raw: RawWorkflowEvent, base: EventBase): RunEvent {
  const reason = readString(raw.data, 'reason');
  return textEvent(
    base,
    `⚠️ Could not check which effort levels the models of provider '${readString(raw.data, 'provider')}' offer${reason ? `: ${reason}` : ''}. The run started.`
  );
}

/** Normalize stored events; unknown payloads remain available behind the System toggle. */
export function toRunEvent(raw: RawWorkflowEvent): RunEvent {
  const base: EventBase = {
    id: raw.id,
    runId: raw.workflow_run_id,
    timestamp: raw.created_at,
    nodeId: raw.step_name,
  };
  // A row an older Archon wrote may carry a type no longer in the list.
  const mapper = isWorkflowEventType(raw.event_type) ? EVENT_MAPPERS[raw.event_type] : toFallback;
  return mapper(raw, base);
}

/** The engine's state for one node, served as `run.nodes` on the run-detail response. */
export type RunNodeState = components['schemas']['WorkflowRunDetail']['run']['nodes'][number];

/**
 * One node's display record: its `node_transition` events grouped under the
 * engine's state for it, so the run stream renders one divider per node
 * instead of one per raw transition.
 */
export interface NodeRun {
  /** `step_name`, the engine's `node_id`. */
  nodeId: string;
  nodeName: string;
  status: RunNodeState['state'];
  /** Earliest transition timestamp — positions the single divider in the stream. */
  startedAt: string;
  /**
   * Timestamp of the transition that produced `status`; null while running or pending.
   * A replayed `completed` node ends at its completion, or at the replay when none is in view.
   */
  endedAt: string | null;
  durationMs: number | null;
  /** From the attempt behind the state; null for a pending or skipped node and for non-AI nodes. */
  binding: StepBinding | null;
  /** From the `node_completed` behind a `completed` state; null for non-AI nodes and every other state. */
  costUsd: Reported<number>;
  costPartial: boolean;
  costScope: CostScope | null;
  numTurns: Reported<number>;
  tokens: Reported<TokenUsage>;
  stopReason: string | null;
  skipReason: string | null;
  skipExpr: string | null;
  /** From the `node_completed` behind a `completed` state of a `bash:` or `script:` node. */
  output: NodeOutput | null;
  /** The typed result from the same `node_completed`; null when it has none. */
  structuredOutput: unknown;
  /** From the `node_failed` behind a `failed` state. */
  error: string | null;
  /** The failure kind from the same `node_failed`. */
  failureKind: string | null;
  /** A `workflow:` fan-out node's per-slot record, from the engine's node state. */
  fanOutOutcome: RunNodeState['fan_out_outcome'];
  /**
   * The provider whose slot a running node is waiting for, by its own events: its last slot
   * wait since it last started is `waiting`. Null otherwise.
   */
  slotWait: string | null;
}

const TRANSITION_FOR_STATE: Partial<
  Record<RunNodeState['state'], NodeTransitionEvent['transition']>
> = {
  completed: 'completed',
  failed: 'failed',
  skipped: 'skipped',
};

/**
 * Groups a run's `node_transition` events under the engine's node states. The
 * state is the engine's, copied verbatim; the console keeps no fold of its own,
 * because a client fold drifts from the engine whenever a node event (a resume
 * reset, a suspension) is taught to one and not the other. A served node with no
 * transitions yet has no stream position and is not returned. Sorted by
 * `startedAt`.
 */
export function foldNodeRuns(events: RunEvent[], nodes: readonly RunNodeState[]): NodeRun[] {
  const byNode = groupTransitionsByNode(events);
  const slotWaits = slotWaitsByNode(events);
  const runs: NodeRun[] = [];
  for (const node of nodes) {
    const transitions = byNode.get(node.node_id);
    if (transitions === undefined) continue;
    const slotWait = node.state === 'running' ? (slotWaits.get(node.node_id) ?? null) : null;
    runs.push({ ...toNodeRun(node, transitions), slotWait });
  }
  return runs.sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime());
}

/**
 * Each node's open slot wait, read in stream order: a `waiting` opens it, and the node's
 * `admitted` or any transition of its own (an end, or a retry's new start) closes it.
 */
function slotWaitsByNode(events: RunEvent[]): Map<string, string> {
  const open = new Map<string, string>();
  for (const e of events) {
    if (e.nodeId === null) continue;
    if (e.kind === 'slot_wait' && e.state === 'waiting') open.set(e.nodeId, e.provider);
    else if (e.kind === 'slot_wait' || e.kind === 'node_transition') open.delete(e.nodeId);
  }
  return open;
}

function groupTransitionsByNode(events: RunEvent[]): Map<string, NodeTransitionEvent[]> {
  const byNode = new Map<string, NodeTransitionEvent[]>();
  for (const e of events) {
    if (e.kind !== 'node_transition' || e.nodeId === null) continue;
    const list = byNode.get(e.nodeId) ?? [];
    list.push(e);
    byNode.set(e.nodeId, list);
  }
  return byNode;
}

/** What one node's transitions say, read in stream order. */
interface TransitionScan {
  startedAt: string;
  nodeName: string;
  lastStarted: NodeTransitionEvent | null;
  lastCompleted: NodeTransitionEvent | null;
  lastSkipped: NodeTransitionEvent | null;
  /** The latest transition matching the node's state; null for a non-terminal state. */
  ended: NodeTransitionEvent | null;
}

function scanTransitions(
  transitions: NodeTransitionEvent[],
  endingTransition: NodeTransitionEvent['transition'] | undefined
): TransitionScan {
  const scan: TransitionScan = {
    startedAt: transitions[0]?.timestamp ?? '',
    nodeName: '',
    lastStarted: null,
    lastCompleted: null,
    lastSkipped: null,
    ended: null,
  };
  for (const t of transitions) {
    if (new Date(t.timestamp).getTime() < new Date(scan.startedAt).getTime()) {
      scan.startedAt = t.timestamp;
    }
    if (scan.nodeName === '' && t.nodeName !== '') scan.nodeName = t.nodeName;
    if (t.transition === 'started') scan.lastStarted = t;
    else if (t.transition === 'completed') scan.lastCompleted = t;
    else if (t.transition === 'skipped') scan.lastSkipped = t;
    if (t.transition === endingTransition) scan.ended = t;
  }
  return scan;
}

/**
 * What the node left behind. Only a `failed` transition carries an error, and `ended`
 * is that transition only for a failed node.
 */
function nodeResult(
  completed: NodeTransitionEvent | null,
  ended: NodeTransitionEvent | null
): Pick<NodeRun, 'output' | 'structuredOutput' | 'error' | 'failureKind'> {
  return {
    output: completed?.output ?? null,
    structuredOutput: completed?.structuredOutput ?? null,
    error: ended?.error ?? null,
    failureKind: ended?.failureKind ?? null,
  };
}

/** What the attempt behind the node's state ran on, so a retry never shows an earlier one's model. */
function nodeBinding(state: RunNodeState['state'], scan: TransitionScan): StepBinding | null {
  switch (state) {
    case 'completed':
      return scan.lastCompleted?.binding ?? null;
    case 'failed':
      return scan.ended?.binding ?? null;
    case 'running':
      return scan.lastStarted?.binding ?? null;
    case 'pending':
    case 'skipped':
      return null;
  }
}

function toNodeRun(
  node: RunNodeState,
  transitions: NodeTransitionEvent[]
): Omit<NodeRun, 'slotWait'> {
  const scan = scanTransitions(transitions, TRANSITION_FOR_STATE[node.state]);
  const { startedAt, nodeName, lastCompleted, lastSkipped, ended } = scan;
  // The attempt behind a `completed` state. A prior-success replay (a `skipped`
  // transition) restates the latest completion rather than producing one, so that
  // completion still owns the cost and end. Any other state shows no cost: a node
  // reset to pending or re-run to failure must not carry an earlier attempt's spend.
  const completed = node.state === 'completed' ? lastCompleted : null;
  // A replayed node whose completion is not in view ends at the replay.
  const end = ended ?? (node.state === 'completed' ? lastSkipped : null);
  return {
    nodeId: node.node_id,
    nodeName: nodeName !== '' ? nodeName : node.node_id,
    status: node.state,
    startedAt,
    endedAt: end?.timestamp ?? null,
    durationMs: end?.durationMs ?? null,
    binding: nodeBinding(node.state, scan),
    costUsd: completed?.costUsd ?? null,
    costPartial: completed?.costPartial ?? false,
    costScope: completed?.costScope ?? null,
    numTurns: completed?.numTurns ?? null,
    tokens: completed?.tokens ?? null,
    stopReason: completed?.stopReason ?? null,
    // Only a `skipped` state's own transition carries these; a replay's are not shown.
    skipReason: ended?.skipReason ?? null,
    skipExpr: ended?.skipExpr ?? null,
    ...nodeResult(completed, ended),
    fanOutOutcome: node.fan_out_outcome,
  };
}

/**
 * Per-node terminal tally for a run's node-count readout (e.g. `7/8 nodes`), from
 * the engine's node states: `total` = nodes in a terminal state, `completed` =
 * nodes the engine reports completed.
 */
export function countTerminalNodes(nodes: readonly RunNodeState[]): {
  completed: number;
  total: number;
} {
  let completed = 0;
  let total = 0;
  for (const node of nodes) {
    if (node.state === 'running' || node.state === 'pending') continue;
    total += 1;
    if (node.state === 'completed') completed += 1;
  }
  return { completed, total };
}

function warningText(value: unknown, heading: string): string {
  const warnings = Array.isArray(value)
    ? value.filter((warning): warning is string => typeof warning === 'string')
    : [];
  return warnings.length > 0
    ? `${heading}:\n${warnings.map(warning => `- ${warning}`).join('\n')}`
    : `${heading}.`;
}
