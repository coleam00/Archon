import { createLogger } from '@archon/paths';
import {
  getWorkflowEventEmitter,
  type WorkflowEmitterEvent,
} from '@archon/workflows/event-emitter';
import {
  TERMINAL_RUN_EVENT_TYPES,
  terminalRunStatusForEventType,
  type RunTerminalStatus,
  TERMINAL_RUN_EVENT_TYPE,
  nodeSkipReasonSchema,
  skipCauseSchema,
  type NodeSkipReason,
  type SkipCause,
  type RunAttention,
} from '@archon/workflows/schemas/workflow-run';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import {
  NODE_STATE_EVENT_TYPES,
  WORKFLOW_EVENT_TYPES,
  nodeStateOfEvent,
  type WorkflowEventType,
} from '@archon/workflows/store';
import { readNodeRecordEvent } from '@archon/workflows/node-record-reader';
import { composedOrigin } from '@archon/workflows/schemas/node-execution';
import type { SSETransport } from './transport';
import type { DagNodeSseEvent } from './workflow-event.schemas';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('adapter.web.bridge');
  return cachedLog;
}

export function mapWorkflowEvent(event: WorkflowEmitterEvent): string | null {
  switch (event.type) {
    case 'run_attention_changed':
      return JSON.stringify({
        type: 'workflow_status',
        runId: event.runId,
        workflowName: '',
        status: 'running',
        timestamp: Date.now(),
      } satisfies WorkflowStatusSsePayload);
    case 'workflow_started':
    case 'workflow_completed':
    case 'workflow_failed':
      return mapWorkflowStatusEvent(event);

    case 'loop_iteration_started':
      return JSON.stringify({
        type: 'workflow_step',
        runId: event.runId,
        nodeId: event.nodeId,
        step: event.iteration - 1,
        total: event.maxIterations,
        name: `iteration-${String(event.iteration)}`,
        status: 'running',
        iteration: event.iteration,
        timestamp: Date.now(),
      });

    case 'loop_iteration_completed':
      return JSON.stringify({
        type: 'workflow_step',
        runId: event.runId,
        nodeId: event.nodeId,
        step: event.iteration - 1,
        // total: 0 intentionally — maxIterations is not carried by loop_iteration_completed/failed events.
        // workflow-store.ts handleLoopIteration guards against 0 by preserving the prior wf.maxIterations value.
        total: 0,
        name: `iteration-${String(event.iteration)}`,
        status: 'completed',
        duration: event.duration,
        iteration: event.iteration,
        timestamp: Date.now(),
      });

    case 'loop_iteration_failed':
      return JSON.stringify({
        type: 'workflow_step',
        runId: event.runId,
        nodeId: event.nodeId,
        step: event.iteration - 1,
        // total: 0 intentionally — maxIterations is not carried by loop_iteration_completed/failed events.
        // workflow-store.ts handleLoopIteration guards against 0 by preserving the prior wf.maxIterations value.
        total: 0,
        name: `iteration-${String(event.iteration)}`,
        status: 'failed',
        iteration: event.iteration,
        timestamp: Date.now(),
      });

    case 'workflow_artifact':
      return JSON.stringify({
        type: 'workflow_artifact',
        runId: event.runId,
        artifactType: event.artifactType,
        label: event.label,
        url: event.url,
        path: event.path,
        timestamp: Date.now(),
      });

    case 'node_started':
    case 'node_suspended':
    case 'node_completed':
    case 'node_failed':
    case 'node_skipped': {
      return mapDagNodeEvent(event);
    }

    case 'node_skipped_prior_success':
      return JSON.stringify({
        type: 'dag_node',
        runId: event.runId,
        nodeId: event.nodeId,
        name: event.nodeName,
        composed: event.composed,
        status: 'completed',
        timestamp: Date.now(),
      } satisfies DagNodeSseEvent);

    case 'provider_event':
      // The engine's record, unchanged: only the frame's type names the SSE channel.
      return JSON.stringify({ ...event, type: 'workflow_provider_event' });

    case 'approval_pending':
      return JSON.stringify({
        type: 'workflow_status',
        runId: event.runId,
        workflowName: '',
        status: 'paused',
        timestamp: Date.now(),
        approval: {
          nodeId: event.nodeId,
          message: event.message,
          ...(event.gate !== undefined ? { decisions: event.gate.decisions } : {}),
          pauseId: event.pauseId,
        },
      } satisfies WorkflowStatusSsePayload);

    case 'workflow_cancelled':
      return JSON.stringify({
        type: 'workflow_status',
        runId: event.runId,
        workflowName: '',
        status: 'cancelled',
        timestamp: Date.now(),
      } satisfies WorkflowStatusSsePayload);

    case 'container_lifecycle':
      return JSON.stringify({
        type: 'workflow_container_lifecycle',
        runId: event.runId,
        phase: event.phase,
        ...(event.containerId !== undefined ? { containerId: event.containerId } : {}),
        timestamp: Date.now(),
      });

    default: {
      const exhaustiveCheck: never = event;
      getLog().warn(
        { type: (exhaustiveCheck as { type: string }).type },
        'unhandled_workflow_event'
      );
      return null;
    }
  }
}

function mapWorkflowStatusEvent(
  event: Extract<
    WorkflowEmitterEvent,
    { type: 'workflow_started' | 'workflow_completed' | 'workflow_failed' }
  >
): string {
  return JSON.stringify({
    type: 'workflow_status',
    runId: event.runId,
    workflowName: event.workflowName,
    status:
      event.type === 'workflow_started'
        ? 'running'
        : event.type === 'workflow_completed'
          ? 'completed'
          : 'failed',
    error: event.type === 'workflow_failed' ? event.error : undefined,
    timestamp: Date.now(),
  } satisfies WorkflowStatusSsePayload);
}

function mapDagNodeEvent(
  event: Extract<
    WorkflowEmitterEvent,
    { type: 'node_started' | 'node_suspended' | 'node_completed' | 'node_failed' | 'node_skipped' }
  >
): string {
  const payload: DagNodeSseEvent = {
    type: 'dag_node',
    runId: event.runId,
    nodeId: event.nodeId,
    name: event.nodeName,
    composed: event.composed,
    status:
      event.type === 'node_started' || event.type === 'node_suspended'
        ? 'running'
        : event.type === 'node_completed'
          ? 'completed'
          : event.type === 'node_failed'
            ? 'failed'
            : 'skipped',
    duration: event.type === 'node_completed' ? event.duration : undefined,
    error: event.type === 'node_failed' ? event.error : undefined,
    reason: event.type === 'node_skipped' ? event.reason : undefined,
    cause: event.type === 'node_skipped' ? event.cause : undefined,
    execution: event.execution,
    timestamp: Date.now(),
  };
  return JSON.stringify(payload);
}

/** Read the first present string field from a parsed event `data` object. */
function dataStr(data: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = data[k];
    if (typeof v === 'string') return v;
  }
  return undefined;
}

function dataSkipReason(data: Record<string, unknown>): NodeSkipReason | undefined {
  const parsed = nodeSkipReasonSchema.safeParse(data.reason);
  return parsed.success ? parsed.data : undefined;
}

function dataSkipCause(data: Record<string, unknown>): SkipCause | undefined {
  const parsed = skipCauseSchema.safeParse(data.cause);
  return parsed.success ? parsed.data : undefined;
}

/** DB event_type → run-level status, emitted as a `workflow_status` SSE event. */
type RowWorkflowStatus = 'running' | RunTerminalStatus | 'paused';
const ROW_WORKFLOW_STATUS: Partial<Record<string, RowWorkflowStatus>> = {
  ...Object.fromEntries(
    TERMINAL_RUN_EVENT_TYPES.map(
      eventType => [eventType, terminalRunStatusForEventType(eventType)] as const
    )
  ),
  workflow_started: 'running',
  run_attention_changed: 'running',
  // A node suspends as its run pauses: a gate pause commits its node_suspended (or
  // writeback_requested) row with the run's paused status, and a child_workflow, fan_out
  // or write-back pause writes no other row the dashboard could read. (A container wait
  // records its suspension just before the pause; the frame is a cue to refetch, so a
  // pause that then loses to a cancel still shows the true status.)
  node_suspended: 'paused',
  writeback_requested: 'paused',
  wait_started: 'paused',
  wait_completed: 'running',
  source_released: 'paused',
  operator_paused: 'paused',
} satisfies Partial<Record<WorkflowEventType, RowWorkflowStatus>>;

/** DB event_type → node-level status, emitted as a `dag_node` SSE event. */
type RowNodeStatus = DagNodeSseEvent['status'];
/** Loop iterations are not node state; their rows still trigger the dashboard's refetch. */
const ROW_LOOP_ITERATION_STATUS: Partial<Record<string, RowNodeStatus>> = {
  loop_iteration_started: 'running',
  loop_iteration_completed: 'completed',
  loop_iteration_failed: 'failed',
} satisfies Partial<Record<WorkflowEventType, RowNodeStatus>>;

/**
 * A node-state row's status is the engine's (`nodeStateOfEvent`), so a scheduled retry
 * reads as running here as everywhere else. A row that sends its node back to pending (a
 * resume reset) emits nothing, as before.
 */
function rowNodeStatus(eventType: string): RowNodeStatus | undefined {
  const nodeStateType = NODE_STATE_EVENT_TYPES.find(type => type === eventType);
  if (!nodeStateType) return ROW_LOOP_ITERATION_STATUS[eventType];
  const state = nodeStateOfEvent(nodeStateType);
  return state === 'pending' ? undefined : state;
}

const ROW_APPROVAL_STATUS: Partial<Record<string, 'paused' | 'running'>> = {
  approval_requested: 'paused',
  approval_received: 'running',
} satisfies Partial<Record<WorkflowEventType, RowWorkflowStatus>>;

/** SSE payload shapes the console dashboard reacts to — a typed contract for the hand-built JSON. */
interface WorkflowStatusSsePayload {
  type: 'workflow_status';
  runId: string;
  workflowName: string;
  status: RowWorkflowStatus;
  error?: string;
  /**
   * `decisions` only for a pause that takes an answer, and never on a row-mapped frame; the
   * client refetches the run for them.
   */
  approval?: Pick<
    Extract<WorkflowEmitterEvent, { type: 'approval_pending' }>,
    'nodeId' | 'message' | 'pauseId'
  > & { decisions?: Extract<RunAttention, { kind: 'awaiting_response' }>['decisions'] };
  timestamp: number;
}

/**
 * The persisted event types the dashboard poller reads from the store feed —
 * exactly the ones `mapWorkflowEventRow` maps, so high-frequency `provider_event`
 * rows never reach the poller.
 */
export const DASHBOARD_SOURCE_EVENT_TYPES: readonly WorkflowEventType[] =
  WORKFLOW_EVENT_TYPES.filter(
    type =>
      type in ROW_WORKFLOW_STATUS ||
      type in ROW_APPROVAL_STATUS ||
      rowNodeStatus(type) !== undefined
  );

/**
 * Map a persisted workflow_events DB row to a dashboard SSE event string (or null
 * to skip). This is the only mapping from a workflow event to a `__dashboard__`
 * frame: the DashboardEventPoller applies it to rows written by ANY process, this
 * server's runs and out-of-process CLI runs alike, so each row becomes one frame
 * in one shape.
 *
 * Only emits the event types the dashboard reacts to — `workflow_status` and
 * `dag_node` (the client `invalidate('runs')` + refetches on those). Every other
 * event type, including high-frequency `provider_event` rows and internal markers, is
 * skipped — the surrounding lifecycle events already trigger the refetch. Keyed by `workflow_run_id`; since the client
 * refetches rather than applying the payload, the exact field values are
 * best-effort (the REST refetch is the source of truth).
 */
export function mapWorkflowEventRow(row: WorkflowEventRow): string | null {
  const timestamp = Date.now();
  const workflowStatus = ROW_WORKFLOW_STATUS[row.event_type];
  if (workflowStatus) return mapWorkflowStatusRow(row, workflowStatus, timestamp);
  const approvalStatus = ROW_APPROVAL_STATUS[row.event_type];
  if (approvalStatus) return mapApprovalRow(row, approvalStatus, timestamp);
  const nodeStatus = rowNodeStatus(row.event_type);
  if (nodeStatus) return mapNodeRow(row, nodeStatus, timestamp);
  return null;
}

function mapWorkflowStatusRow(
  row: WorkflowEventRow,
  workflowStatus: RowWorkflowStatus,
  timestamp: number
): string {
  const runId = row.workflow_run_id;
  const data = row.data;
  const payload: WorkflowStatusSsePayload = {
    type: 'workflow_status',
    runId,
    workflowName: dataStr(data, 'workflow_name', 'workflowName') ?? '',
    status: workflowStatus,
    error: row.event_type === TERMINAL_RUN_EVENT_TYPE.failed ? dataStr(data, 'error') : undefined,
    timestamp,
  };
  return JSON.stringify(payload);
}

function mapApprovalRow(
  row: WorkflowEventRow,
  approvalStatus: NonNullable<(typeof ROW_APPROVAL_STATUS)[string]>,
  timestamp: number
): string {
  const runId = row.workflow_run_id;
  const data = row.data;
  const payload: WorkflowStatusSsePayload = {
    type: 'workflow_status',
    runId,
    workflowName: '',
    status: approvalStatus,
    timestamp,
    approval:
      approvalStatus === 'paused'
        ? {
            nodeId: row.step_name ?? dataStr(data, 'nodeId', 'node_id') ?? '',
            message: dataStr(data, 'message') ?? '',
          }
        : undefined,
  };
  return JSON.stringify(payload);
}

function mapNodeRow(row: WorkflowEventRow, nodeStatus: RowNodeStatus, timestamp: number): string {
  const runId = row.workflow_run_id;
  const data = row.data;
  const record = readNodeRecordEvent(row);
  const payload: DagNodeSseEvent = {
    type: 'dag_node',
    runId,
    nodeId: row.step_name ?? '',
    name: row.step_name ?? '',
    composed: record?.data.node ? composedOrigin(record.data.node) : undefined,
    status: nodeStatus,
    error:
      row.event_type === 'node_failed' || row.event_type === 'loop_iteration_failed'
        ? dataStr(data, 'error')
        : undefined,
    reason: row.event_type === 'node_skipped' ? dataSkipReason(data) : undefined,
    cause: row.event_type === 'node_skipped' ? dataSkipCause(data) : undefined,
    execution: record?.metadata,
    timestamp,
  };
  return JSON.stringify(payload);
}

export class WorkflowEventBridge {
  private unsubscribeWorkflowEvents: (() => void) | null = null;
  private onStepTransition: ((workerConversationId: string) => void) | null = null;

  constructor(private transport: SSETransport) {}

  /**
   * Register a callback that fires on step transitions (completed/failed).
   * Used by WebAdapter to flush worker conversation buffers so workflow logs
   * are persisted promptly instead of waiting for the 30s periodic flush.
   */
  setStepTransitionCallback(cb: (workerConversationId: string) => void): void {
    this.onStepTransition = cb;
  }

  /**
   * Subscribe to WorkflowEventEmitter and forward each event to its run's conversation
   * stream. The dashboard stream is not fed from here: `DashboardEventPoller` maps
   * stored rows for every run, this server's included.
   */
  start(): void {
    const emitter = getWorkflowEventEmitter();
    this.unsubscribeWorkflowEvents = emitter.subscribe((event: WorkflowEmitterEvent) => {
      const conversationId = emitter.getConversationId(event.runId);
      if (!conversationId) return;
      const sseEvent = mapWorkflowEvent(event);
      if (sseEvent) this.transport.emitWorkflowEvent(conversationId, sseEvent);
    });
  }

  stop(): void {
    if (this.unsubscribeWorkflowEvents) {
      this.unsubscribeWorkflowEvents();
      this.unsubscribeWorkflowEvents = null;
    }
  }

  /**
   * Bridge workflow events from a worker conversation to a parent conversation's SSE stream.
   * Forwards compact progress events (step progress, status).
   */
  bridgeWorkerEvents(workerConversationId: string, parentConversationId: string): () => void {
    const emitter = getWorkflowEventEmitter();

    const unsubscribe = emitter.subscribeForConversation(
      workerConversationId,
      (event: WorkflowEmitterEvent) => {
        const sseEvent = mapWorkflowEvent(event);
        // Provider events stay on the worker's stream, where the run view reads them.
        if (sseEvent && event.type !== 'provider_event') {
          // Send to parent's stream (not worker's)
          this.transport.emitWorkflowEvent(parentConversationId, sseEvent);
        }
        // Flush worker conversation buffer on step transitions so workflow logs
        // are available via REST immediately, not after the 30s periodic flush.
        if (
          this.onStepTransition &&
          (event.type === 'loop_iteration_completed' ||
            event.type === 'loop_iteration_failed' ||
            event.type === 'node_completed' ||
            event.type === 'node_failed')
        ) {
          this.onStepTransition(workerConversationId);
        }
      }
    );

    return unsubscribe;
  }
}
