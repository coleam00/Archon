import { observeRunOwner, ownerReads } from '@archon/core/services/run-attention-watch';
import { DETACHED_RUN_STOP_HANDOFF_GRACE_MS } from '@archon/core/services/run-stop-bounds';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { resolveRunAttention } from '@archon/workflows/run-attention-resolution';
import { runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import {
  TERMINAL_WORKFLOW_STATUSES,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import { executionClaim } from '@archon/workflows/store';
import { ownerLostCommands } from './workflow-attention-text';
import { getLog } from './workflow-shared';
import { WAIT_CONTINUATION_POLL_MS } from './workflow-wait-continuation';

type OwnerStore = Parameters<typeof observeRunOwner>[0];

/** The run to move on once no process is left for `run`: a sub-run it waits on, or itself. */
async function runToMoveOn(store: OwnerStore, run: WorkflowRun): Promise<WorkflowRun> {
  const resolution = await resolveRunAttention(ownerReads(store), run);
  if (resolution.kind !== 'owner_required') return run;
  const { activeRuns } = resolution;
  const unfinished = activeRuns.find(({ status }) => !TERMINAL_WORKFLOW_STATUSES.includes(status));
  if (unfinished !== undefined) return unfinished;
  // A finished sub-run is continued by its parent, which may be a sub-run of `run` itself.
  const parent = activeRuns[0]?.parent_run_id;
  return (parent ? await store.getWorkflowRun(parent) : null) ?? run;
}

/**
 * Whether the process a followed run waits on is gone, asked on each poll: answers the run to move
 * on, `run` itself or the sub-run it waits on. The rule is attention's (`observeRunOwner`), so an
 * owner that cannot be ruled out is never reported lost. It is asked every few seconds, and a loss
 * is reported once it held for the time a stopping process has to record its end.
 */
export function followOwner(host: {
  deps: { store: OwnerStore };
}): (run: WorkflowRun) => Promise<WorkflowRun | undefined> {
  const { store } = host.deps;
  let execution = '';
  let nextLookAt = 0;
  let goneSince: number | undefined;
  let lost: WorkflowRun | undefined;
  return async run => {
    const now = JSON.stringify([
      run.status,
      executionClaim(run.metadata),
      runStopRequest(run) !== undefined,
    ]);
    if (now !== execution) {
      execution = now;
      nextLookAt = 0;
      goneSince = undefined;
      lost = undefined;
    }
    if (Date.now() < nextLookAt) return lost;
    nextLookAt = Date.now() + WAIT_CONTINUATION_POLL_MS;
    try {
      if ((await observeRunOwner(store, run)) !== 'unreachable') {
        goneSince = undefined;
        lost = undefined;
        return undefined;
      }
      goneSince ??= Date.now();
      if (Date.now() - goneSince >= DETACHED_RUN_STOP_HANDOFF_GRACE_MS)
        lost = await runToMoveOn(store, run);
    } catch (error) {
      // A failed read says nothing about the owner: the last answer stands until the next one.
      getLog().warn({ err: error as Error, runId: run.id }, 'cli.follow_owner_read_failed');
    }
    return lost;
  };
}

/**
 * That nothing executes `lost`, the run or sub-run `run` waits on, and what moves it on. Only
 * abandon is named for a run asked to stop, since resuming it would undo that, and for a sub-run
 * that never started, which has nothing to resume. Attention names the same.
 */
export function ownerLostText(run: WorkflowRun, lost: WorkflowRun): string {
  const lead =
    lost.id === run.id
      ? `Run ${run.id} is ${run.status}`
      : `Run ${run.id} waits on its sub-run ${lost.id}, which is ${lost.status}`;
  const next =
    runStopRequest(lost) !== undefined || lost.status === 'pending'
      ? `End it with: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', lost.id)}`
      : ownerLostCommands(lost.id);
  return `${lead} but its owner is gone. ${next}`;
}
