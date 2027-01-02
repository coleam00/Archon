import { tellOperator } from '@archon/paths/operator-warning';
import { lostRunOf, observeRunOwner } from '@archon/core/services/run-attention-watch';
import { DETACHED_RUN_STOP_HANDOFF_GRACE_MS } from '@archon/core/services/run-stop-bounds';
import {
  ownerLostMovesText,
  ownerLostRun,
  waitsOnLostText,
} from '@archon/workflows/owner-lost-text';
import { runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { executionClaim } from '@archon/workflows/store';
import { getLog } from './workflow-shared';
import { WAIT_CONTINUATION_POLL_MS } from './workflow-wait-continuation';

type OwnerStore = Parameters<typeof observeRunOwner>[0];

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
        lost = await lostRunOf(store, run);
    } catch (error) {
      // A failed read says nothing about the owner: the last answer stands until the next one.
      getLog().warn({ err: error as Error, runId: run.id }, 'cli.follow_owner_read_failed');
      tellOperator(
        `Could not read whether run ${run.id}'s process is alive, and will look again: ${(error as Error).message}`
      );
    }
    return lost;
  };
}

/** That nothing executes `lost`, the run or sub-run `run` waits on, and what moves it on. */
export function ownerLostText(run: WorkflowRun, lost: WorkflowRun): string {
  const lead =
    lost.id === run.id
      ? `Run ${run.id} is ${run.status}`
      : `Run ${run.id} ${waitsOnLostText(lost)}`;
  return `${lead} but its owner is gone.\n  ${ownerLostMovesText(ownerLostRun(lost))}`;
}
