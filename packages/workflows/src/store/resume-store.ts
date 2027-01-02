import type { CheckoutClaimedRun, CheckoutUse } from './checkout-claim';
import type { PauseCursor, ResumeClaimCursor } from './continuation-cursors';
import type { ResumeCheckoutReleasedError } from './errors';
import type { RerunPlan } from '../rerun';
import type { WorkflowRun } from '../schemas/workflow-run';

/** Finding a stopped run that is due, claiming one to continue it, and giving back what a paused run holds. */
export interface IRunResumeStore {
  /**
   * Whether other Archon homes can open this store. In a store that only this home opens, every
   * run is this home's.
   */
  canBeShared(): boolean;
  /**
   * Return at most `limit` due continuations, defaulting to 25: time and usage-limit waits past
   * their deadline, usage limits a credential switch released, signaled event waits with a pause
   * id, due quota resumes, attention waits answered (`answeredPauseContinuation`) or past their
   * deadline (`overduePause`), and runs with an unreadable source (`readSourceRelease`). Timed
   * ones earliest first, answered pauses after.
   * A run refused for capacity (`readCapacityWait`) is due only while no other run keeps it out of
   * its slot (`resumeRunHolder`). When the slots cannot be read it is due, and its claim decides.
   * With `takes`, only the runs it accepts are returned and count toward `limit`, so the runs one
   * host leaves alone never hide the ones it takes.
   */
  listDueWorkflowContinuations(
    now: Date,
    limit?: number,
    takes?: (run: WorkflowRun) => Promise<boolean>
  ): Promise<WorkflowRun[]>;
  /**
   * Flip a resumable run to `running`, mint a new execution claim and record the calling
   * process as its execution owner in the same update (`currentExecutionOwner`), or throw
   * `WorkflowNotResumableError` (`WorkflowRunStateError` when the run is missing). A failed or paused run resumes with or without a
   * `cursor`. A `running` run resumes only with an `ownerless` cursor whose claim still
   * matches; the caller has checked that no owner answers for it, and an admitted one
   * keeps the resource slot it already holds. That cursor must carry the caller's held
   * live-owner lease for this run, or the store throws before it changes anything
   * (`requireOwnerlessLease`).
   *
   * A resume of a failed or paused run admitted through a resource start takes a slot or throws
   * `WorkflowResourceBusyError` (`decideStart`). A paused run refused while ready
   * to continue (answered, due or signaled, or claimed with a `cursor`) records its first
   * refusal (`CAPACITY_WAIT_METADATA_KEY`) before the error is thrown, so it keeps its place
   * while the host retries (`resumeRefusal`).
   *
   * A failed run on an item resumes only while no other run of its workflow holds that
   * item; otherwise it stays failed and `WorkflowItemHeldError` is thrown. It resumes only
   * while no other run holds its checkout (`decideCheckout`); otherwise it stays failed and
   * `ResumeCheckoutHeldError` is thrown. A paused or running run never gave its checkout up.
   * A run that recorded no checkout is placed in `use.workingPath` (`CheckoutUse`).
   *
   * `rerun` names finished steps to do again. The claim records it in the same transaction
   * (`resumeTransition`), so a later resume of the run does not reuse their results either.
   */
  resumeWorkflowRun(
    id: string,
    cursor?: ResumeClaimCursor,
    use?: CheckoutUse,
    rerun?: RerunPlan
  ): Promise<CheckoutClaimedRun>;
  /**
   * The refusal `resumeWorkflowRun` would throw now for run `id`'s released checkout, or
   * undefined. A continuation reads it before any check of its own host, so a checkout that is
   * gone or being removed is known even where its directory is missing; a resume still refuses
   * in its own write.
   */
  readCheckoutRefusal(id: string): Promise<ResumeCheckoutReleasedError | undefined>;
  /**
   * Give back the resource slot of a run admitted through a resource start, while it is
   * still paused at exactly `cursor`, and clear any capacity wait it carries. Called once
   * nothing of the run executes any more. `released` is false when the run moved on, never
   * held a slot, or already gave it back; a capacity wait then stays, keeping its place.
   */
  releasePausedRunSlot(id: string, cursor: PauseCursor): Promise<{ released: boolean }>;
  /**
   * Claim an engine-cancelled fan-out child for immediate in-process recovery. Like a failed
   * run's resume, it throws `ResumeCheckoutHeldError` while another run holds its checkout. Any
   * other run throws `WorkflowRunStateError`.
   */
  recoverCancelledFanOutRun(id: string, use?: CheckoutUse): Promise<CheckoutClaimedRun>;
}
