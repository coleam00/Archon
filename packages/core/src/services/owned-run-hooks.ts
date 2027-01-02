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
    /** The claim of this execution; undefined until it can be settled under that claim. */
    getExecutionClaim: () => string | null | undefined;
    /**
     * Supplied by a resume: fail it with `reason` instead of executing it. Call it while
     * `getExecutionClaim` is undefined. What the resume is doing then, such as restarting a
     * container, finishes first. A resume the engine had not admitted yet can still be refused.
     */
    interruptPreparation?: (reason: Error) => void;
    /**
     * Settle the run's container, if it has one. Call it once the run's end is recorded, before
     * an exit that skips the execution's own release of it.
     */
    teardown: () => Promise<void>;
  }) => () => void;
  /**
   * The PID of a detached process that leads its own process group. Registering it lets
   * `archon workflow cancel` terminate that tree.
   */
  detachedProcessPid?: number;
}
