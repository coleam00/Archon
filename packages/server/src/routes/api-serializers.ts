import type { z } from '@hono/zod-openapi';
import type { Codebase, Conversation } from '@archon/core';
import { toIsoTimestamp } from '@archon/core/db/timestamps';
import type { MessageRow } from '@archon/core/schemas/message';
import type { DashboardWorkflowRun, RunOwnerObservation } from '@archon/core/schemas/workflow-run';
import { maskRemoteCredentials } from '@archon/paths/git-remote';
import { eventWaitRef } from '@archon/workflows/attention-queue';
import { nodeCostScope } from '@archon/workflows/node-record-serialization';
import { actorText } from '@archon/workflows/schemas/attention-claim';
import { operatorPause } from '@archon/workflows/schemas/operator-pause';
import { describeRerunRequest, readRerunRequests } from '@archon/workflows/schemas/run-rerun';
import { runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import { SUBRUN_METADATA_KEYS } from '@archon/workflows/schemas/run-metadata';
import type { RunProgress } from '@archon/workflows/schemas/run-progress';
import { runCostMetadataShape } from '@archon/workflows/schemas/run-usage';
import {
  describeOperatorMessage,
  operatorMessageEventDataSchema,
  type WorkflowEventRow,
} from '@archon/workflows/schemas/workflow-event';
import {
  displayedRunOutcome,
  readSuppliedRunInputs,
  recordedResumeRefusal,
  runAttention,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import { boundMetadataToolOutputs } from '../adapters/web/truncate';
import { getLog } from './api-route-kit';
import { codebaseSchema } from './schemas/codebase.schemas';
import { conversationSchema, messageSchema } from './schemas/conversation.schemas';
import {
  dashboardWorkflowRunSchema,
  dashboardWorkflowRunSummarySchema,
  workflowEventSchema,
  workflowRunSchema,
  workflowRunSummarySchema,
} from './schemas/workflow.schemas';

// ---------------------------------------------------------------------------
// API transform helpers (Date → ISO string for wire shape)
// ---------------------------------------------------------------------------

type ApiConversation = z.infer<typeof conversationSchema>;
type ApiCodebase = z.infer<typeof codebaseSchema>;
type ApiMessage = z.infer<typeof messageSchema>;
type ApiWorkflowRun = z.infer<typeof workflowRunSchema>;
type ApiWorkflowRunSummary = z.infer<typeof workflowRunSummarySchema>;
type ApiWorkflowEvent = z.infer<typeof workflowEventSchema>;
type ApiDashboardWorkflowRun = z.infer<typeof dashboardWorkflowRunSchema>;
type ApiDashboardWorkflowRunSummary = z.infer<typeof dashboardWorkflowRunSummarySchema>;

// Rows typed `Date` still arrive as TEXT from SQLite, so a string is rendered too, not passed
// through: `toIsoTimestamp` owns that rule.
function toISOString(val: Date | string): string;
function toISOString(val: Date | string | null | undefined): string | null;
function toISOString(val: Date | string | null | undefined): string | null {
  return val === null || val === undefined ? null : toIsoTimestamp(val);
}

export function toApiConversation(row: Conversation): ApiConversation {
  return {
    ...row,
    created_at: toISOString(row.created_at),
    updated_at: toISOString(row.updated_at),
    deleted_at: toISOString(row.deleted_at),
    last_activity_at: toISOString(row.last_activity_at),
  };
}

export function toApiCodebase(row: Codebase): ApiCodebase {
  const { storage_key: _storageKey, commands: _commands, ...project } = row;
  return {
    ...project,
    repository_url: row.repository_url && maskRemoteCredentials(row.repository_url),
    created_at: toISOString(row.created_at),
    updated_at: toISOString(row.updated_at),
  };
}

export function toApiMessage(row: MessageRow): ApiMessage {
  let metadata = row.metadata;
  if (typeof metadata !== 'string') {
    try {
      metadata = JSON.stringify(metadata);
    } catch (e) {
      getLog().error(
        { err: e as Error, messageId: row.id },
        'api.message_metadata_serialize_failed'
      );
      metadata = '{}';
    }
  }
  // Bound tool_result outputs in hydration responses — the DB keeps the full
  // value; only the browser-bound payload is capped (see #2236).
  return { ...row, metadata: boundMetadataToolOutputs(metadata) };
}

/**
 * An event with what the console cannot work out, because it cannot import the engine: what its
 * cost measures, and an operator's message or request to do steps again in words.
 * `leftByRunEnd` is the run's `messagesLeftByRunEnd`.
 */
export function toApiWorkflowEvent(
  event: WorkflowEventRow,
  leftByRunEnd: ReadonlySet<string>
): ApiWorkflowEvent {
  if (typeof event.data.cost_usd === 'number')
    return { ...event, cost_scope: nodeCostScope(event.data) };
  const [rerun] = readRerunRequests([event]);
  if (rerun !== undefined) return { ...event, rerun_text: describeRerunRequest(rerun) };
  if (event.event_type !== 'operator_message' || event.step_name === null) return event;
  const { data } = operatorMessageEventDataSchema.safeParse(event.data);
  if (data === undefined) return event;
  const standing = leftByRunEnd.has(data.messageId)
    ? { ...data, state: 'run_ended' as const }
    : data;
  return { ...event, operator_message: describeOperatorMessage(event.step_name, standing) };
}

function toApiRunAttention(row: WorkflowRun): ApiWorkflowRun['attention'] {
  const attention = runAttention(row);
  return attention?.kind === 'terminal'
    ? { ...attention, at: toISOString(attention.at) }
    : attention;
}

function toApiOperatorPause(row: WorkflowRun): ApiWorkflowRun['operator_pause'] {
  const pause = operatorPause(row);
  return pause && { ...pause, who: actorText(pause.requested) };
}

function toApiRunMetadata(metadata: WorkflowRun['metadata']): ApiWorkflowRun['metadata'] {
  const projected = { ...metadata };
  for (const [key, schema] of Object.entries(runCostMetadataShape)) {
    if (!schema.safeParse(projected[key]).success) delete projected[key];
  }
  return projected;
}

/** The same projection for a list row, without the input payloads a list never serves. */
function toApiRunMetadataSummary(
  metadata: WorkflowRun['metadata']
): ApiWorkflowRunSummary['metadata'] {
  const projected = toApiRunMetadata(metadata);
  delete projected[SUBRUN_METADATA_KEYS.inputs];
  delete projected[SUBRUN_METADATA_KEYS.inputsValues];
  return projected;
}

function toApiRunFields<T extends WorkflowRun>({ owner_seen_at: _ownerSeenAt, ...row }: T) {
  return {
    ...row,
    attention: toApiRunAttention(row),
    operator_pause: toApiOperatorPause(row),
    stop_request: runStopRequest(row) ?? null,
    event_wait_ref: eventWaitRef(row) ?? null,
    resume_refusal: recordedResumeRefusal(row) ?? null,
    displayed_outcome: displayedRunOutcome(row),
    started_at: toISOString(row.started_at),
    active_phase_started_at: toISOString(row.active_phase_started_at),
    completed_at: toISOString(row.completed_at),
    last_activity_at: toISOString(row.last_activity_at),
  };
}

export function toApiWorkflowRun(row: WorkflowRun): ApiWorkflowRun {
  return {
    ...toApiRunFields(row),
    metadata: toApiRunMetadata(row.metadata),
    supplied_inputs: readSuppliedRunInputs(row.metadata),
  };
}

/** A run as `GET /api/workflows/runs` lists it: no input payloads and no supplied inputs. */
export function toApiWorkflowRunSummary(row: WorkflowRun): ApiWorkflowRunSummary {
  return { ...toApiRunFields(row), metadata: toApiRunMetadataSummary(row.metadata) };
}

export function toApiDashboardWorkflowRun(
  row: DashboardWorkflowRun,
  ownerObservation: RunOwnerObservation | null,
  progress: RunProgress | null
): ApiDashboardWorkflowRun {
  return {
    ...toApiRunFields(row),
    metadata: toApiRunMetadata(row.metadata),
    supplied_inputs: readSuppliedRunInputs(row.metadata),
    owner_observation: ownerObservation,
    progress,
  };
}

/** A run as `GET /api/dashboard/runs` lists it: no input payloads and no supplied inputs. */
export function toApiDashboardWorkflowRunSummary(
  row: DashboardWorkflowRun,
  ownerObservation: RunOwnerObservation | null,
  progress: RunProgress | null
): ApiDashboardWorkflowRunSummary {
  return {
    ...toApiRunFields(row),
    metadata: toApiRunMetadataSummary(row.metadata),
    owner_observation: ownerObservation,
    progress,
  };
}
