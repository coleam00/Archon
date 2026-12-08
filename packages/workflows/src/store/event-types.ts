import {
  DEFERRED_NODE_USAGE_EVENT_TYPE,
  NODE_EXECUTION_EVENT_TYPES,
  type SerializedDeferredNodeUsageEvent,
  type SerializedNodeEvent,
} from '../node-record-serialization';
import {
  RUN_BUDGET_REFUSED_EVENT_TYPE,
  RUN_BUDGET_WORK_UNIT_EVENT_TYPE,
  type RunBudgetWorkUnitEvent,
} from '../run-budget';
import type { ProviderEvent } from '@archon/provider-contract';
import type { NodeState } from '../schemas/node-state';
import { TERMINAL_RUN_EVENT_TYPES } from '../schemas/workflow-run';
import { WORKTREE_SETUP_EVENT_TYPES } from '../schemas/worktree-setup';
import { providerSlotWaitEventDataSchema } from '../schemas/workflow-event';

export const PROVIDER_SLOT_WAIT_EVENT_TYPE = 'provider_slot_wait';

export const NODE_LIFECYCLE_EVENT_TYPES = [
  ...Object.values(NODE_EXECUTION_EVENT_TYPES),
  'node_skipped_prior_success',
] as const;

export type NodeLifecycleEventType = (typeof NODE_LIFECYCLE_EVENT_TYPES)[number];

/** Node state writes must remain durable, including resume-cache invalidations. */
export const NODE_STATE_EVENT_TYPES = [
  ...NODE_LIFECYCLE_EVENT_TYPES,
  // #2402 — written when a cached prior-success node is invalidated because a
  // dependency re-executed during the current resume (e.g. an `always_run: true`
  // upstream, or any dep that re-ran with fresh output). `data.prior_output` is the
  // stale cached value being thrown away; `data.invalidating_deps` lists the
  // upstream node ids whose current output no longer matches the prior snapshot.
  // The audit counterpart to the resume cache invalidation; absence never implies
  // the cache was honored — a skipped node only writes `node_skipped_prior_success`.
  'node_prior_cache_invalidated',
  'node_always_run_reset',
  // An attempt failed and the retry loop scheduled another. It follows the attempt's own
  // `node_failed`, and leaves the node running: the attempt's failure is not the node's.
  // `data` carries `nodeId`, `retry_class`, `retry_attempt`, `max_retries`, `delay_ms` and,
  // for a loop iteration, `iteration`.
  'node_retry_scheduled',
] as const;

export type NodeStateEventType = (typeof NODE_STATE_EVENT_TYPES)[number];

/**
 * The state a node-state event leaves its node in. The one event-to-state rule: every
 * node-state fold reads it, so no reader decides on its own whether a node failed.
 */
export function nodeStateOfEvent(eventType: NodeStateEventType): NodeState {
  switch (eventType) {
    case 'node_started':
    case 'node_suspended':
    case 'node_retry_scheduled':
      return 'running';
    case 'node_always_run_reset':
    case 'node_prior_cache_invalidated':
      return 'pending';
    case 'node_completed':
    case 'node_skipped_prior_success':
      return 'completed';
    case 'node_failed':
      return 'failed';
    case 'node_skipped':
      return 'skipped';
  }
  return eventType satisfies never;
}

export function foldActiveNodeIds(
  active: Set<string>,
  stepName: string | null,
  eventType: NodeStateEventType
): void {
  if (!stepName) return;
  if (nodeStateOfEvent(eventType) === 'running') active.add(stepName);
  else active.delete(stepName);
}

/** A node that is active and waiting for a provider slot, by `foldQueuedNodes`. */
export interface QueuedNode {
  node_id: string;
  provider: string;
}

/**
 * Fold one event into `queued` (step to provider): a `provider_slot_wait` that is `waiting`
 * queues its step, and its `admitted`, or any lifecycle event of the step, unqueues it. Read
 * with the active set from `foldActiveNodeIds`, so a wait left by an ended node never counts.
 */
export function foldQueuedNodes(
  queued: Map<string, string>,
  stepName: string | null,
  eventType: string,
  data: unknown
): void {
  if (!stepName) return;
  if (eventType !== PROVIDER_SLOT_WAIT_EVENT_TYPE) {
    if ((NODE_LIFECYCLE_EVENT_TYPES as readonly string[]).includes(eventType))
      queued.delete(stepName);
    return;
  }
  // A state a newer binary added is not one this build can place; it leaves the step as it was.
  const wait = providerSlotWaitEventDataSchema.safeParse(data);
  if (!wait.success) return;
  if (wait.data.state === 'waiting') queued.set(stepName, wait.data.provider);
  else queued.delete(stepName);
}

/** The active steps of `queued`, as a run listing carries them. */
export function queuedNodesOf(
  queued: ReadonlyMap<string, string>,
  active: ReadonlySet<string>
): QueuedNode[] {
  return [...queued]
    .filter(([step]) => active.has(step))
    .map(([node_id, provider]) => ({ node_id, provider }));
}

export const DURABLE_WORKFLOW_EVENT_TYPES = [
  ...NODE_STATE_EVENT_TYPES,
  ...WORKTREE_SETUP_EVENT_TYPES,
  DEFERRED_NODE_USAGE_EVENT_TYPE,
  RUN_BUDGET_WORK_UNIT_EVENT_TYPE,
] as const;
export type DurableWorkflowEventType = (typeof DURABLE_WORKFLOW_EVENT_TYPES)[number];
export type DurableNodeEventInput =
  | NodeStateEventInput
  | SerializedDeferredNodeUsageEvent
  | RunBudgetWorkUnitEvent;

export const WORKFLOW_EVENT_TYPES = [
  'run_attention_changed',
  'attention_notice_sent',
  'workflow_started',
  ...TERMINAL_RUN_EVENT_TYPES,
  // Written for failed-run resume, engine-cancelled fan-out recovery, and resume of
  // paused or stale-running runs with a nonempty metadata.error. Optional data.error
  // preserves cleared legacy failure evidence (#2348); the event does not imply a
  // prior terminal state, and ordinary paused-run resumes use workflow_unpaused.
  'workflow_resumed',
  // The resume CAS moved a paused run back to running, with or without an answer. Every
  // resume of a paused run writes it, so a pause that closes reaches the event feed.
  'workflow_unpaused',
  // Between-run continuation (#2747) — written on the ADOPTING run's log when it
  // starts with `--adopt`/`--supersedes`, so the chain renders from events alone.
  'workflow.run_adopted',
  // Fan-out siblings that shared one checkout (#2777); one row per sibling.
  'workflow.checkout_shared',
  ...DURABLE_WORKFLOW_EVENT_TYPES,
  // #2817 — a node's provider attempt waited for a slot under the provider's concurrency cap,
  // then took one. `data` is `providerSlotWaitEventDataSchema`; `foldQueuedNodes` reads it.
  PROVIDER_SLOT_WAIT_EVENT_TYPE,
  // One per call of a tool an agent node declares under `tools:`. A record of the call,
  // not node state: resume does not read it.
  'script_tool_call',
  'loop_iteration_started',
  'loop_iteration_completed',
  'loop_iteration_failed',
  // #3569 — one provider event in the engine envelope (`schemas/provider-event.ts`).
  // Read through `IWorkflowStore.listProviderEvents`.
  'provider_event',
  'ralph_story_started',
  'ralph_story_completed',
  'approval_requested',
  'approval_received',
  // A paused run's inline notice could not be delivered. The run stays paused; the
  // attention queue is where it is answered. `data` carries `nodeId`, `platform` and the
  // pause `occurrence` (absent on events from before it was recorded), which the push router matches.
  'pause_notice_undelivered',
  'wait_started',
  // A resumed run paused again at the same wait, which has not fired or been answered:
  // `data.kind` is the wait kind. Without it a resume that re-pauses would reach no reader.
  'wait_continued',
  'wait_signaled',
  // An attention wait's answer: `data` carries the surface (`via`), the occurrence it
  // answered and the answer itself; the row's timestamp is when.
  'wait_answered',
  // A label write on an open attention wait: `data` carries the surface (`via`), the
  // occurrence, the keys set and unset, and the revision it produced; the row's
  // timestamp is when.
  'attention_labeled',
  // An ask a completed run left was answered or withdrawn (`schemas/item-ask.ts`). Written
  // on the run that left it, after that run completed; `data` carries the ask's id, the
  // surface (`via`), who (`by`, `fromRun`) and, for an answer, the answer.
  'ask_answered',
  'ask_withdrawn',
  // The last open ask of a run's set closed. Written once, on the run that left the set;
  // `data` counts the asks `answered` and `withdrawn`, so `answered: 0` means none was.
  'asks_settled',
  'wait_completed',
  'wait_expired',
  'quota_resume_scheduled',
  'quota_resume_triggered',
  'quota_resume_exhausted',
  'quota_resume_skipped',
  // #4209 — this host could not read the run's frozen source for a node, so the run was
  // paused instead of failed. `data` carries `node_id`, `path` (when known), `error` and
  // `retry_at`; any host that can read the source continues it.
  'source_released',
  // An operator's pause request took effect at a node boundary: the run moved from running
  // to paused in the same transaction. `data` carries `requested` (who asked, through
  // which surface, when) and `paused_at`.
  'operator_paused',
  'workflow_artifact',
  'integration_operation',
  // A run on an item ended while the item's change had no merge on record, and the engine
  // read the forge for its merge (`observeItemMerge`). `data` carries the `change` and the
  // `outcome`: what `recordForgeMerge` wrote, or `unobserved` with the `reason` nothing
  // was. A change the forge reports open or closed unmerged writes no event.
  'item_merge_observed',
  'node_session_resumed',
  // A persisted session the node did not continue because its provider cannot fork it;
  // continuing in place could put two runs into one provider conversation (#2667).
  'node_session_not_continued',
  // Container isolation backend lifecycle (folder-project container runs).
  // `container_created`/`container_destroyed` bracket the run; `container_stopped`/
  // `container_resumed` bracket a suspend/resume across a pause (Phase C).
  'container_created',
  'container_stopped',
  'container_resumed',
  'container_destroyed',
  // Container write-back gate (Phase C): the finished run's overlay diff is
  // requested (paused for approval), then applied to / discarded from the live root.
  'writeback_requested',
  'writeback_applied',
  'writeback_discarded',
  // Retired with `evidence_policy` (#5630). Nothing writes it; stored rows still hold it.
  'evidence_validation_failed',
  // #2814 — the run budget refused new work, or a spend-limited run's spend could
  // not be measured. `data` carries the reason, refused node, limits and consumption.
  RUN_BUDGET_REFUSED_EVENT_TYPE,
  // #2213 — keys the engine dropped from this run's workflow YAML. Written by the
  // executor at run start for EVERY run that has them, whatever surface started
  // it, so the record does not depend on a chat/console notification being
  // deliverable. `data.warnings` is the message list. Absence means the YAML was
  // clean OR the run predates this event type — never that delivery failed.
  'workflow_parse_warnings',
  // #5185 — a credential check at run start could not decide, and the run started
  // anyway. `data` carries `provider`, optional `vendor`, `source` and the check's
  // `evidence`. Absence means every check decided OR the run predates this event type.
  'credential_check_inconclusive',
  'workflow_cleanup_warning',
  // #2781 — the run's workflow declares `deprecated:`. Written by the executor at
  // run start for every deprecated workflow, whatever surface started it (the
  // chat/console message is best-effort; this is the durable trace).
  // `data.notice` is the composed message; absence means not deprecated OR the run
  // predates this event type.
  'workflow_deprecation_notice',
  // A notice a node of the run emitted (`workflow notice`): something the run did that
  // nobody has to act on. `data` is `workflowNoticeDataSchema`: `text`, `labels` and the
  // emitting `node`; the row's timestamp is when. Never pauses the run.
  'workflow_notice',
  // The engine sent a stalled session a message, or found its provider cannot take one.
  // `data` is `stallMessageEventDataSchema` (`schemas/workflow-event.ts`).
  'stall_message',
  // #2512 — audit snapshot of a composed fan-out's ordered instance set (identity +
  // item per ordinal), written before the first instance schedules.
  'fan_out_instances',
] as const;

export type WorkflowEventType = (typeof WORKFLOW_EVENT_TYPES)[number];

/**
 * Rows that recorded provider activity before `provider_event` replaced them. Nothing
 * writes them any more; `listProviderEvents` translates the ones already stored.
 */
export const LEGACY_PROVIDER_EVENT_TYPES = [
  'tool_called',
  'tool_completed',
  'task_activity',
  'hook_activity',
] as const;

export const PROVIDER_EVENT_ROW_TYPES = ['provider_event', ...LEGACY_PROVIDER_EVENT_TYPES] as const;

/**
 * The provider events run retention deletes from runs past `retention.days`
 * (`IWorkflowStore.deleteRunEventsPastRetention`): `provider_event` rows whose event is
 * streamed reply or reasoning text, or a heartbeat that only reset the idle watchdog. They
 * are the high-volume part of a run's events, and the node's result is recorded apart.
 * Each attempt's first event stays whatever its type, so a saved provider-history cursor keeps
 * its place. Everything else is kept: provider tool calls, hooks, warnings and the rest of
 * the transcript, legacy provider rows, every other row type, and any type added later. Add
 * a type here only when nothing that reads an ended run needs it.
 */
export const DISPOSABLE_PROVIDER_EVENT_TYPES = [
  'agent_message_chunk',
  'agent_thought_chunk',
  'heartbeat',
] as const satisfies readonly ProviderEvent['type'][];

/**
 * Narrow a stored or received type to one this Archon writes. A row an older Archon wrote may
 * carry a type that has since left the list; the caller handles that case on purpose.
 */
export function isWorkflowEventType(value: string): value is WorkflowEventType {
  return WORKFLOW_EVENT_TYPES.some(eventType => eventType === value);
}

export function isDurableWorkflowEventType(
  value: WorkflowEventType
): value is DurableWorkflowEventType {
  return DURABLE_WORKFLOW_EVENT_TYPES.some(eventType => eventType === value);
}

/** The column payload shared by every workflow-event writer. */
export interface WorkflowEventInput<EventType extends WorkflowEventType = WorkflowEventType> {
  workflow_run_id: string;
  event_type: EventType;
  step_index?: number;
  step_name?: string;
  data?: Record<string, unknown>;
}

export type NodeStateEventInput = SerializedNodeEvent;
export type ObservabilityEventInput = WorkflowEventInput<
  Exclude<WorkflowEventType, DurableWorkflowEventType>
>;

/**
 * The event a gate pause commits with its write, so the pause reaches the event feed: the
 * gate node's `node_suspended`, or the container write-back gate's `writeback_requested`.
 */
export type GatePauseEventInput = NodeStateEventInput | WorkflowEventInput<'writeback_requested'>;

/**
 * An audit event written atomically with a gate resolution (#2146). The winning
 * resolver inserts these in the SAME transaction as the resolution UPDATE, so a
 * failed event write rolls the resolution back — a resolved gate can never be
 * left with no audit trail, which the fast-path guard would then wrongly block
 * from retrying. `workflow_run_id` is supplied by the CAS function.
 */
export type GateResolutionEvent =
  | Omit<NodeStateEventInput, 'workflow_run_id'>
  | {
      event_type: Exclude<WorkflowEventType, NodeStateEventInput['event_type']>;
      step_name: string;
      data: Record<string, unknown>;
    };
