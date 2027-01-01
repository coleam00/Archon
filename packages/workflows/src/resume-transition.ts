import type { ArchonBuild } from '@archon/git/archon-build';
import type { WorkflowRun } from './schemas/workflow-run';
import {
  CAPACITY_WAIT_METADATA_KEY,
  RUN_STOP_REASON_METADATA_KEY,
  SOURCE_RELEASE_METADATA_KEY,
  TOOL_CALL_ATTENTION_METADATA_KEY,
  pendingScheduledResume,
  readWorkflowWaitContext,
} from './schemas/workflow-run';
import { archonBuildsPatch } from './schemas/archon-builds';
import {
  CANCELLED_REASON_METADATA_KEY,
  EXECUTION_OWNER_METADATA_KEY,
} from './schemas/run-metadata';
import { CONTINUATION_RETRY_METADATA_KEY } from './schemas/continuation-retry';
import { CONTINUATION_GIVEN_UP_METADATA_KEY } from './schemas/continuation-give-up';
import { CONTINUATION_REFUSED_METADATA_KEY } from './schemas/continuation-refusal';
import { RUN_FAILED_METADATA_KEY } from './schemas/item-role';
import { OPERATOR_PAUSE_METADATA_KEY } from './schemas/operator-pause';
import { START_WAIT_METADATA_KEY } from './schemas/start-wait';
import { STOP_REQUEST_METADATA_KEY } from './schemas/run-stop-request';
import {
  EXECUTION_CLAIM_METADATA_KEY,
  currentExecutionOwner,
  workflowUnpausedEvent,
  type WorkflowEventInput,
} from './store';

/** The metadata a pending claim writes: this process as owner, `build`, and no start wait left. */
export function claimMetadata(build: ArchonBuild): WorkflowRun['metadata'] {
  return {
    [START_WAIT_METADATA_KEY]: null,
    [EXECUTION_OWNER_METADATA_KEY]: currentExecutionOwner(),
    ...archonBuildsPatch({}, build, 'start'),
  };
}

/**
 * Null patch values clear metadata; each adapter applies its native merge semantics.
 * The new claim and this process as its owner land in one update (`currentExecutionOwner`),
 * with `build`, the Archon this process runs.
 *
 * A `cancelled` run here is a fan-out child being recovered. Each store decides which
 * cancelled runs may be (`FAN_OUT_CANCEL_REASONS`); this owns what changes once one is.
 */
export function resumeTransition(
  run: Pick<WorkflowRun, 'id' | 'status' | 'metadata'>,
  build: ArchonBuild
): {
  metadataPatch: WorkflowRun['metadata'];
  events: WorkflowEventInput[];
} {
  const metadataPatch: WorkflowRun['metadata'] = {
    [TOOL_CALL_ATTENTION_METADATA_KEY]: null,
    error: null,
    [CANCELLED_REASON_METADATA_KEY]: null,
    [RUN_STOP_REASON_METADATA_KEY]: null,
    [RUN_FAILED_METADATA_KEY]: null,
    [CONTINUATION_RETRY_METADATA_KEY]: null,
    [CONTINUATION_GIVEN_UP_METADATA_KEY]: null,
    [CONTINUATION_REFUSED_METADATA_KEY]: null,
    [CAPACITY_WAIT_METADATA_KEY]: null,
    [SOURCE_RELEASE_METADATA_KEY]: null,
    [OPERATOR_PAUSE_METADATA_KEY]: null,
    [STOP_REQUEST_METADATA_KEY]: null,
    [EXECUTION_CLAIM_METADATA_KEY]: crypto.randomUUID(),
    [EXECUTION_OWNER_METADATA_KEY]: currentExecutionOwner(),
    ...archonBuildsPatch(run.metadata, build, 'resume'),
  };
  const events: WorkflowEventInput[] = [];
  const error =
    typeof run.metadata.error === 'string' && run.metadata.error !== '' ? run.metadata.error : null;
  if (run.status === 'failed' || run.status === 'cancelled' || error !== null)
    events.push({
      workflow_run_id: run.id,
      event_type: 'workflow_resumed',
      data: error === null ? {} : { error },
    });
  if (run.status === 'paused') events.push(workflowUnpausedEvent(run.id));
  // A usage-limit wait ends at admission so its nodes can run again. A children wait ends
  // there too: its node re-runs, re-inspects its children and pauses again if they still
  // hold it. Read as stored: a run asked to stop has no current wait, but its resume ends this one.
  const waitKind = readWorkflowWaitContext(run.metadata.wait)?.kind;
  if (waitKind === 'quota' || waitKind === 'children') metadataPatch.wait = null;
  const scheduled = pendingScheduledResume(run);
  if (scheduled !== undefined) {
    metadataPatch.scheduled_resume = { ...scheduled, triggeredAt: new Date().toISOString() };
    events.push({
      workflow_run_id: run.id,
      event_type: 'quota_resume_triggered',
      data: { attempt: scheduled.attempt, resume_at: scheduled.resumeAt },
    });
  }
  return { metadataPatch, events };
}
