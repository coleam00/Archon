import { ownerReads, runOwnerLossWatch } from '@archon/core/services/run-attention-watch';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { needsOwnProcess, resolveRunAttention } from '@archon/workflows/run-attention-resolution';
import { runAttention } from '@archon/workflows/schemas/run-attention';
import { runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import {
  TERMINAL_WORKFLOW_STATUSES,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import { executionClaim } from '@archon/workflows/store';
import { ownerLostCommands } from './workflow-attention-text';
import { getLog } from './workflow-shared';
import { WAIT_CONTINUATION_POLL_MS } from './workflow-wait-continuation';

type OwnerStore = Parameters<typeof runOwnerLossWatch>[0];
type OwnerReads = ReturnType<typeof ownerReads>;

/** Whether the process a followed run waits on is proven gone, asked on each poll. */
export interface FollowedOwner {
  /** The run whose process is gone: `run`, as last read, or the sub-run it waits on. */
  lost(run: WorkflowRun): Promise<WorkflowRun | undefined>;
  close(): void;
}

/**
 * The run whose process has to move `run` on: itself, or the sub-run a parent paused on its
 * children waits for. A finished sub-run is continued by its parent. Null when none is needed.
 */
async function executingRun(store: OwnerReads, run: WorkflowRun): Promise<WorkflowRun | null> {
  if (await needsOwnProcess(store, run)) return run;
  if (runAttention(run)?.kind !== 'blocked_on_children') return null;
  const resolution = await resolveRunAttention(store, run);
  if (resolution.kind !== 'owner_required') return null;
  const active = resolution.activeRuns[0];
  if (active === undefined) return null;
  if (!TERMINAL_WORKFLOW_STATUSES.includes(active.status)) return active;
  return active.parent_run_id === null ? null : await store.getWorkflowRun(active.parent_run_id);
}

/**
 * Watch the process a followed run waits on, by the rule `workflow wait` and attention use
 * (`runOwnerLossWatch`), so an owner that cannot be ruled out, or a run being handed to a new
 * executor, is never reported lost. The watch runs beside the transcript poll, which only reads
 * its answer; which run to watch is read again when `run` changes and every few seconds.
 */
export function followOwner(host: { deps: { store: OwnerStore } }): FollowedOwner {
  const { store } = host.deps;
  const watchOwner = runOwnerLossWatch(store);
  const reads = ownerReads(store);
  let watch:
    | { execution: string; controller: AbortController; state: 'watching' | 'lost' | 'ended' }
    | undefined;
  let answer: WorkflowRun | undefined;
  let read = '';
  let nextReadAt = 0;
  const start = (execution: string, run: WorkflowRun, claim: string | null): void => {
    watch?.controller.abort();
    const controller = new AbortController();
    const started: NonNullable<typeof watch> = { execution, controller, state: 'watching' };
    watch = started;
    void watchOwner(run.id, controller.signal, claim).then(
      loss => {
        started.state = loss === null ? 'ended' : 'lost';
      },
      (error: unknown) => {
        // A failed read says nothing about the owner; a later poll starts the watch again.
        started.state = 'ended';
        if (!controller.signal.aborted)
          getLog().warn({ err: error as Error, runId: run.id }, 'cli.follow_owner_watch_failed');
      }
    );
  };
  const readLoss = async (run: WorkflowRun): Promise<WorkflowRun | undefined> => {
    const executing = await executingRun(reads, run);
    if (executing === null) {
      watch?.controller.abort();
      watch = undefined;
      return undefined;
    }
    const claim = executionClaim(executing.metadata);
    const execution = JSON.stringify([executing.id, claim]);
    if (watch?.execution === execution && watch.state === 'lost') return executing;
    // An ended watch found that the run needed no process then; it may again.
    if (watch?.execution !== execution || watch.state === 'ended')
      start(execution, executing, claim);
    return undefined;
  };
  return {
    lost: async run => {
      const claimOfRun = executionClaim(run.metadata);
      const now = JSON.stringify([run.status, claimOfRun, runStopRequest(run) !== undefined]);
      const newlyLost = watch?.state === 'lost' && answer === undefined;
      if (!newlyLost && now === read && Date.now() < nextReadAt) return answer;
      read = now;
      nextReadAt = Date.now() + WAIT_CONTINUATION_POLL_MS;
      try {
        answer = await readLoss(run);
      } catch (error) {
        // A failed read says nothing about the owner: the last answer stands until the next one.
        getLog().warn({ err: error as Error, runId: run.id }, 'cli.follow_owner_read_failed');
      }
      return answer;
    },
    close: () => watch?.controller.abort(),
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
