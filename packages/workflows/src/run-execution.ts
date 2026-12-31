/**
 * One execution of a run's nodes in this process: the executor holds it from before the first
 * node until the last one stopped. While it is held the run counts as executing here
 * (`enterRunExecution`), and the run's row says when this process was last there
 * (`owner_seen_at`), whatever kind of step runs. This is the only writer of that column.
 */
import { createLogger } from '@archon/paths';
import { enterRunExecution } from './run-scratch';
import type { IWorkflowStore } from './store';

/** How often the row is told this process is there; `OWNER_QUIET_MS` allows several misses. */
export const OWNER_SEEN_INTERVAL_MS = 60_000;

/**
 * Begin executing `runId`, until the returned function is called. A write that fails is logged
 * and tried again at the next interval: it never fails the run. The returned function settles
 * once no write is in flight, so nothing of this touches the store afterwards.
 */
export function beginRunExecution(
  store: Pick<IWorkflowStore, 'recordOwnerSeen'>,
  runId: string
): () => Promise<void> {
  const leave = enterRunExecution(runId);
  let writing: Promise<void> | undefined;
  const write = async (): Promise<void> => {
    try {
      await store.recordOwnerSeen(runId);
    } catch (err) {
      createLogger('workflow.run-execution').warn(
        { err, workflowRunId: runId },
        'run_execution.owner_seen_write_failed'
      );
    }
  };
  const beat = (): void => {
    writing ??= write().finally(() => {
      writing = undefined;
    });
  };
  beat();
  const timer = setInterval(beat, OWNER_SEEN_INTERVAL_MS);
  timer.unref();
  return async () => {
    leave();
    clearInterval(timer);
    await writing;
  };
}
