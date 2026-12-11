import { ChildRunRedirectError } from '@archon/core/operations/workflow-operations';
import {
  displayedRunOutcome,
  isApprovalContext,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import type { WorkflowCommandSurface } from '@archon/workflows/deps';
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import { pauseAnswerLines } from '@archon/workflows/pause-answer';
import { parseRunUsage } from '@archon/workflows/schemas/run-usage';
import type { ChatRunEvent } from '@archon/chat-contract';
import {
  getWorkflowEventEmitter,
  type WorkflowEmitterEvent,
} from '@archon/workflows/event-emitter';
import * as workflowDb from '@archon/core/db/workflows';
import * as conversationDb from '@archon/core/db/conversations';
import { createLogger } from '@archon/paths';
import type { ChatSupervisor } from './supervisor';
import type { RunTriggers } from './run-triggers';

type WorkflowStarted = Extract<ChatRunEvent, { type: 'workflow_started' }>;
/** A chat run event before routing supplies the platform conversation id. */
type ProjectedRunEvent =
  | Exclude<ChatRunEvent, WorkflowStarted>
  | Omit<WorkflowStarted, 'conversationId'>;

export function runTotalCostUsd(run: WorkflowRun): number | undefined {
  return parseRunUsage(run.metadata).costUsd;
}

/**
 * The outcome fields a chat message carries for a run, from the engine's display rule. A
 * run that did not complete gets none. `authoredOutcome` is the boolean form, set only
 * when the run's outcome is boolean, for plugins that read only that field.
 */
export function chatRunOutcome(
  run: Pick<WorkflowRun, 'status' | 'outcome' | 'completed_outcome'>
): { completedOutcome?: string; authoredOutcome?: NonNullable<WorkflowRun['outcome']> } {
  const completedOutcome = displayedRunOutcome(run);
  if (completedOutcome === null) return {};
  return { completedOutcome, ...(run.outcome !== null ? { authoredOutcome: run.outcome } : {}) };
}

export function projectRunEvent(event: WorkflowEmitterEvent): ProjectedRunEvent | undefined {
  const runId = event.runId;
  switch (event.type) {
    case 'workflow_started':
      return { type: 'workflow_started', runId, workflowName: event.workflowName };
    case 'node_started':
    case 'node_suspended':
      return {
        type: 'node_state',
        runId,
        nodeId: event.nodeId,
        nodeName: event.nodeName,
        state: 'running',
      };
    case 'node_skipped_prior_success':
      return {
        type: 'node_state',
        runId,
        nodeId: event.nodeId,
        nodeName: event.nodeName,
        state: 'completed',
      };
    case 'node_completed':
      return {
        type: 'node_state',
        runId,
        nodeId: event.nodeId,
        nodeName: event.nodeName,
        state: 'completed',
        durationMs: event.duration,
      };
    case 'node_failed':
      return {
        type: 'node_state',
        runId,
        nodeId: event.nodeId,
        nodeName: event.nodeName,
        state: 'failed',
        error: event.error,
        ...failureKindOf(event.execution),
      };
    case 'node_skipped':
      return {
        type: 'node_state',
        runId,
        nodeId: event.nodeId,
        nodeName: event.nodeName,
        state: 'skipped',
      };
    case 'approval_pending':
      // A parent paused on its sub-runs takes no answer: no decisions and no answer lines.
      // `applyRunDetails` points its message at the children instead.
      return {
        type: 'approval_pending',
        runId,
        nodeId: event.nodeId,
        message: event.message,
        decisions: event.gate?.decisions ?? [],
        pauseId: event.pauseId,
        ...(event.gate !== undefined
          ? { answerLines: pauseAnswerLines(CLI_WORKFLOW_SURFACE, event.gate) }
          : {}),
      };
    case 'workflow_completed':
      return { type: 'terminal', runId, status: 'completed' };
    case 'workflow_failed':
      // The kind travels on the event, from the terminal record of this very failure.
      return {
        type: 'terminal',
        runId,
        status: 'failed',
        error: event.error,
        ...(event.failureKind !== undefined ? { failureKind: event.failureKind } : {}),
      };
    case 'workflow_cancelled':
      return { type: 'terminal', runId, status: 'cancelled', error: event.reason };
    case 'loop_iteration_started':
    case 'loop_iteration_completed':
    case 'loop_iteration_failed':
    case 'workflow_artifact':
    case 'provider_event':
    case 'container_lifecycle':
    case 'run_attention_changed':
      return undefined;
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

/** The failure kind a node's execution record carries; nothing when it recorded none. */
function failureKindOf(execution: NodeFailedExecution): { failureKind?: string } {
  const lifecycle = execution?.lifecycle;
  return lifecycle?.status === 'failed' && lifecycle.failureKind !== undefined
    ? { failureKind: lifecycle.failureKind }
    : {};
}
type NodeFailedExecution = Extract<WorkflowEmitterEvent, { type: 'node_failed' }>['execution'];

function applyRunDetails(
  run: WorkflowRun,
  routed: ChatRunEvent,
  platform: string,
  platforms: ReadonlyMap<string, WorkflowCommandSurface>
): void {
  const approval = run.metadata.approval;
  const children =
    routed.type === 'approval_pending' &&
    isApprovalContext(approval) &&
    approval.nodeId === routed.nodeId &&
    approval.pauseId === routed.pauseId
      ? approval.type === 'child_workflow' && approval.childRunId
        ? [approval.childRunId]
        : approval.type === 'fan_out'
          ? (approval.childRunIds ?? [])
          : []
      : [];
  if (routed.type === 'approval_pending' && children.length > 0) {
    const surface = platforms.get(platform);
    if (!surface) throw new Error(`Chat platform ${platform} is unavailable`);
    routed.message = new ChildRunRedirectError(
      run.id,
      children,
      routed.nodeId,
      'approve'
    ).messageFor(surface);
  }
  if (routed.type === 'terminal') {
    // The row may be newer than the event: a failed or cancelled run resumed in place can
    // have completed since. Only a completed event takes the completion's outcome.
    if (routed.status === 'completed') Object.assign(routed, chatRunOutcome(run));
    const cost = runTotalCostUsd(run);
    if (cost !== undefined) routed.totalCostUsd = cost;
  }
}

/** A run's start as its plugin receives it: in its thread, naming the message that started it. */
function routedStart(
  projected: Omit<WorkflowStarted, 'conversationId'>,
  conversationId: string,
  triggerMessageId: string | undefined
): WorkflowStarted {
  return {
    ...projected,
    conversationId,
    ...(triggerMessageId === undefined ? {} : { triggerMessageId }),
  };
}

export function subscribeChatRunEvents(
  plugins: ReadonlyMap<string, ChatSupervisor>,
  platforms: ReadonlyMap<string, WorkflowCommandSurface>,
  triggers: RunTriggers
): () => void {
  const log = createLogger('server.chat-events');
  const emitter = getWorkflowEventEmitter();
  let stopped = false;
  // Routing reads the DB in emission order; delivery runs on one chain per
  // plugin so a stalled plugin's runEvent never delays another plugin's events.
  let routing = Promise.resolve();
  const deliveries = new Map<string, Promise<void>>();
  const unsubscribe = emitter.subscribe(event => {
    const projected = projectRunEvent(event);
    if (!projected) return;
    const fail = (): void => {
      log.warn({ eventType: event.type }, 'chat.run_event_failed');
    };
    routing = routing
      .then(async () => {
        if (stopped) return;
        const run = await workflowDb.getWorkflowRun(event.runId);
        if (!run) return;
        const id = run.parent_conversation_id ?? run.conversation_id;
        if (!id) return;
        const conversation = await conversationDb.getConversationById(id);
        if (!conversation?.platform_conversation_id) return;
        const platform = conversation.platform_type;
        const plugin = plugins.get(platform);
        if (!plugin?.plugin.descriptor.capabilities.runEvents) return;
        const routed: ChatRunEvent =
          projected.type === 'workflow_started'
            ? routedStart(projected, conversation.platform_conversation_id, triggers.take(run.id))
            : projected;
        applyRunDetails(run, routed, platform, platforms);
        const delivery = (deliveries.get(platform) ?? Promise.resolve())
          .then(async () => {
            if (!stopped) await plugin.runEvent(routed);
          })
          .catch(fail);
        deliveries.set(platform, delivery);
      })
      .catch(fail);
  });
  return () => {
    stopped = true;
    unsubscribe();
  };
}
