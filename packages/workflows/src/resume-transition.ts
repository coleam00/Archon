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
import { serializeNodeStateRecord } from './node-record-serialization';
import type { RerunPlan } from './rerun';
import { RERUN_REQUESTED_EVENT_TYPE } from './schemas/run-rerun';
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
 *
 * `rerun` records an operator's request to do finished steps again (`planRerun`), so it holds
 * whatever becomes of this resume before it reaches them.
 */
export function resumeTransition(
  run: Pick<WorkflowRun, 'id' | 'status' | 'metadata'>,
  build: ArchonBuild,
  rerun?: RerunPlan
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
  const wait = readWorkflowWaitContext(run.metadata.wait);
  if (wait?.kind === 'quota' || wait?.kind === 'children') metadataPatch.wait = null;
  const scheduled = pendingScheduledResume(run);
  if (scheduled !== undefined) {
    metadataPatch.scheduled_resume = { ...scheduled, triggeredAt: new Date().toISOString() };
    events.push({
      workflow_run_id: run.id,
      event_type: 'quota_resume_triggered',
      data: { attempt: scheduled.attempt, resume_at: scheduled.resumeAt },
    });
  }
  if (rerun !== undefined) {
    // The wait of a step that runs again asks from the new results, also when it was answered.
    // A loop group's wait names the group, and only a group of the run's own graph holds one.
    if (rerun.steps.some(({ node }) => node.id === wait?.nodeId)) metadataPatch.wait = null;
    // Asking for steps again answers no other question, so that one is asked again as it was.
    else if (wait?.kind === 'attention' && wait.answer === undefined)
      metadataPatch.wait = { ...wait, staysOpen: true };
    events.push(...rerunEvents(run.id, rerun));
  }
  return { metadataPatch, events };
}

/** The request, then one row for each step whose earlier result is not reused. */
function rerunEvents(runId: string, { request, steps }: RerunPlan): WorkflowEventInput[] {
  return [
    {
      workflow_run_id: runId,
      event_type: RERUN_REQUESTED_EVENT_TYPE,
      data: request,
    },
    ...steps.map(({ node, invalidatingDeps }) =>
      serializeNodeStateRecord({
        runId,
        path: node.id,
        node,
        cache: { action: 'invalidated', invalidatingDeps, requestedBy: 'operator' },
      })
    ),
  ];
}
