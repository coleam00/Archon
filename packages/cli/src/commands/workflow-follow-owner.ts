import { runOwnerLossWatch } from '@archon/core/services/run-attention-watch';
import { runAttention } from '@archon/workflows/schemas/run-attention';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { executionClaim } from '@archon/workflows/store';
import { getLog } from './workflow-shared';
import { WAIT_CONTINUATION_POLL_MS } from './workflow-wait-continuation';

/** Whether the process that executes a followed run is proven gone, asked on each poll. */
export interface FollowedOwner {
  /** `run`, as last read, has lost its owner; the same execution stays lost once it is. */
  lost(run: WorkflowRun): boolean;
  close(): void;
}

/**
 * Watch the owner of a followed run by the rule `workflow wait` and attention use
 * (`runOwnerLossWatch`), so an owner that cannot be ruled out, or a run being handed to a new
 * executor, is never reported lost. The watch runs beside the transcript poll, so a poll only
 * reads its answer. Each execution of the run gets a watch of its own.
 */
export function followOwner(host: {
  deps: { store: Parameters<typeof runOwnerLossWatch>[0] };
}): FollowedOwner {
  const watchOwner = runOwnerLossWatch(host.deps.store);
  let watch: { claim: string | null; controller: AbortController; running: boolean } | undefined;
  let lostClaim: { claim: string | null } | undefined;
  let nextWatchAt = 0;
  const start = (runId: string, claim: string | null): void => {
    watch?.controller.abort();
    const controller = new AbortController();
    const started = { claim, controller, running: true };
    watch = started;
    nextWatchAt = Date.now() + WAIT_CONTINUATION_POLL_MS;
    void watchOwner(runId, controller.signal, claim)
      .then(loss => {
        if (loss !== null && !controller.signal.aborted) lostClaim = { claim };
      })
      .catch((error: unknown) => {
        // A failed read says nothing about the owner; a later poll starts the watch again.
        if (!controller.signal.aborted)
          getLog().warn({ err: error as Error, runId }, 'cli.follow_owner_watch_failed');
      })
      .finally(() => {
        started.running = false;
      });
  };
  return {
    lost: run => {
      const needsOwner =
        run.status === 'running' || runAttention(run)?.kind === 'blocked_on_children';
      if (!needsOwner) return false;
      const claim = executionClaim(run.metadata);
      if (lostClaim?.claim === claim) return true;
      // An ended watch found that the run needed no process of its own then; it may again.
      if (watch?.claim !== claim || (!watch.running && Date.now() >= nextWatchAt))
        start(run.id, claim);
      return false;
    },
    close: () => watch?.controller.abort(),
  };
}
