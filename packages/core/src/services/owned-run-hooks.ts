import type { RunLiveOwner } from './run-live-owner';

/**
 * What a process that executes exactly one run supplies to the start or resume that executes
 * it. A server supplies neither: its process hosts many runs.
 */
export interface OwnedRunHooks {
  /**
   * Called once this process holds the run's exact live-owner lock, before the engine
   * claims the run. Returns the release, called once the execution settles or is refused. The
   * CLI settles the owned run on a graceful signal here, with process-wide handlers.
   */
  guardOwnedRun?: (owned: {
    runId: string;
    liveOwner: RunLiveOwner;
    /** The claim of this execution; undefined until the engine admits it. */
    getExecutionClaim: () => string | null | undefined;
  }) => () => void;
  /**
   * The PID of a detached process that leads its own process group. Registering it lets
   * `archon workflow cancel` terminate that tree.
   */
  detachedProcessPid?: number;
}
