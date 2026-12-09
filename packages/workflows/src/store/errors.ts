import type { ResourceBlocker } from '../resource-start-store';
import { describeHolds, type Hold } from '../schemas/hold';
import { describeRunLimit, type RunLimit } from '../schemas/run-limit';
import { existsSync, statSync } from 'node:fs';
import type { WorkflowRun, WorkflowRunStatus } from '../schemas/workflow-run';

/** Only a zero-row pause CAS produces this error; storage failures must propagate. */
export class WorkflowRunPauseConflictError extends Error {
  constructor(runId: string) {
    super(`Workflow run not found or not in running state (id: ${runId})`);
    this.name = 'WorkflowRunPauseConflictError';
  }
}

/**
 * Thrown by resumeWorkflowRun when the target run is no longer in a resumable
 * state (already running/terminal, or concurrently resumed). Callers translate
 * this into a user-facing "already being resumed" message instead of leaking
 * the raw internal error string.
 */
export class WorkflowNotResumableError extends Error {
  constructor(
    public readonly runId: string,
    public readonly currentStatus: string
  ) {
    super(
      `Workflow run is not resumable (id: ${runId}, status: ${currentStatus}). ` +
        'It may have already been resumed, completed, or cancelled.'
    );
    this.name = 'WorkflowNotResumableError';
  }
}

/**
 * What a refused resume leaves behind: a failed run stays failed; a paused run stays
 * paused, and `waiting` means it also keeps its place as a capacity waiter.
 */
export type ResumeRefusedState = 'failed' | 'paused' | 'waiting';

export class WorkflowResourceBusyError extends Error {
  constructor(
    public readonly runId: string,
    public readonly blocker: ResourceBlocker,
    public readonly refusal: ResumeRefusedState = 'failed'
  ) {
    const reason = `Workflow run '${runId}' cannot resume while ${blocker.kind === 'run' ? 'resource owner' : 'queued request'} '${blocker.id}' has priority.`;
    super(
      refusal === 'waiting'
        ? `${reason} It stays paused and keeps its place; a continuation host continues it once capacity frees.`
        : refusal === 'paused'
          ? `${reason} It stays paused; a continuation host continues it once its wait ends and capacity frees.`
          : reason
    );
    this.name = 'WorkflowResourceBusyError';
  }
}

/**
 * Another run of the same workflow holds the item this run is on (`holdsItem`), so this run
 * cannot be claimed or resumed now. Thrown by `claimPendingWorkflowRun` and
 * `resumeWorkflowRun`; nothing was written. A pending run that gets it waits and asks again,
 * or is refused under `--no-wait`.
 */
export class WorkflowItemHeldError extends Error {
  constructor(
    public readonly runId: string,
    public readonly holderRunId: string,
    public readonly workflow: string,
    public readonly itemKey: string
  ) {
    super(`Item '${itemKey}' is held by run ${holderRunId} of workflow '${workflow}'.`);
    this.name = 'WorkflowItemHeldError';
  }
}

/**
 * Another run holds the checkout this run would start in (`decideCheckout`). Thrown by
 * `claimPendingWorkflowRun`; nothing was written and the run is still pending. `heldByCaller`:
 * the holder is the run that started this one from a node, or one of its ancestors.
 */
export class CheckoutHeldError extends Error {
  constructor(
    public readonly runId: string,
    public readonly holderRunId: string,
    public readonly workingPath: string,
    public readonly heldByCaller = false
  ) {
    super(`Checkout '${workingPath}' is held by run ${holderRunId}.`);
    this.name = 'CheckoutHeldError';
  }
}

/**
 * A claim or a resume was asked to run in another directory than the run recorded. The rule
 * decides the recorded checkout, so a run works only there (`movedCheckoutRefusal`). Nothing
 * was written.
 */
export class CheckoutMovedError extends Error {
  constructor(public readonly runId: string) {
    super(`Run '${runId}' works only in the checkout it recorded, not in another directory.`);
    this.name = 'CheckoutMovedError';
  }
}

/**
 * `resumeWorkflowRun` or `recoverCancelledFanOutRun` refused a run because another run took
 * its checkout after it ended (`decideCheckout`). Nothing was written: the run keeps `status`
 * and can resume once the holder ends.
 */
export class ResumeCheckoutHeldError extends Error {
  constructor(
    public readonly runId: string,
    public readonly status: WorkflowRunStatus,
    public readonly holderRunId: string
  ) {
    super(
      `The checkout of run ${runId} is held by run ${holderRunId}. ` +
        `The run stays ${status}; resume it once that run ends.`
    );
    this.name = 'ResumeCheckoutHeldError';
  }
}

/**
 * A hold keeps the start (`keepingHolds`), so admission does not admit it. Thrown by
 * `admitPendingRun`, by `claimPendingWorkflowRun` for a top-level run nothing admitted, and by
 * `resumeWorkflowRun` for a failed top-level run; nothing was written. A hand start that gets
 * it waits and asks again, or is refused under `--no-wait`. `holds` is every hold keeping it.
 */
export class StartHeldError extends Error {
  constructor(public readonly holds: readonly Hold[]) {
    super(`The start is held by ${describeHolds(holds)}.`);
    this.name = 'StartHeldError';
  }
}

/**
 * The install's run limit (`concurrency.runs`) is full and the run is not inside a tree that
 * already counts, so it is not admitted now. Thrown by `admitPendingRun`,
 * `claimPendingWorkflowRun` and `resumeWorkflowRun` (a hand start, or a failed tree's resume);
 * nothing was written. A hand start that gets it waits and asks again, or is refused under
 * `--no-wait`.
 */
export class RunLimitError extends Error {
  constructor(public readonly runLimit: RunLimit) {
    super(`The run limit is full (${describeRunLimit(runLimit)}).`);
    this.name = 'RunLimitError';
  }
}

/**
 * A concurrency number in the install config (`concurrency.*`) is invalid, so what it
 * governs is refused, never run without the limit. Thrown before anything is written; the
 * message names the file, the key and the problem.
 */
export class ConcurrencyConfigError extends Error {
  constructor(configPath: string, detail: string, refused: string) {
    super(
      `Invalid concurrency config in '${configPath}': ${detail}. ` +
        `${refused} are refused until the config is fixed.`
    );
    this.name = 'ConcurrencyConfigError';
  }
}

/**
 * Why a still-pending run's claim was refused by its own state rather than by a wait:
 * `checkout_released`, no worktree record of the checkout it starts from is active, or one
 * is being removed; `admission_revoked`, the resource slot its start was admitted to is no
 * longer held for it.
 */
export type PendingClaimRefusal = 'checkout_released' | 'admission_revoked';

/**
 * `claimPendingWorkflowRun` refused a run that is still pending, for a `PendingClaimRefusal`;
 * nothing was written. Nothing else would start the run, so the process that tried, which is
 * the one that knows why, fails it with this message instead of leaving it pending.
 */
export class PendingClaimRefusedError extends Error {
  constructor(
    public readonly runId: string,
    public readonly reason: PendingClaimRefusal
  ) {
    super(
      reason === 'checkout_released'
        ? `Run ${runId} was not started: the worktree it starts from was released (its records are destroyed, or it is being removed) before the run could start.`
        : `Run ${runId} was not started: the resource slot it was admitted to is no longer held for it.`
    );
    this.name = 'PendingClaimRefusedError';
  }
}

/**
 * A store refused to delete a workflow run, and nothing was deleted. The message says why
 * (not found, not terminal, open asks or waits, sub-runs that have not ended) and what the
 * operator does first, so a caller reports it as given.
 */
export class WorkflowRunDeleteRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowRunDeleteRefusedError';
  }
}

/**
 * The refusal for a run that a run which has not ended continues from
 * (`adopted_from_run_id`). An adopter reads the source's artifacts as `$ADOPTED_RUN_DIR`
 * until it ends, and deleting the source removes them. Both stores word it the same way.
 */
export function liveAdoptersRefusal(
  runId: string,
  adopters: readonly { id: string; status: string }[]
): WorkflowRunDeleteRefusedError {
  const runs = adopters.map(run => `${run.id} (${run.status})`).join(', ');
  return new WorkflowRunDeleteRefusedError(
    `Cannot delete workflow run ${runId}: runs that continue from it have not ended: ${runs}. They read its artifacts. Wait for them to end, or cancel or abandon them, then delete it.`
  );
}

/**
 * The refusal for a run whose sub-runs, at any depth, have not ended. Deleting the run would
 * cut their parent link, so each would count as a tree of its own under `concurrency.runs`.
 * Both stores word it the same way.
 */
export function liveDescendantsRefusal(
  runId: string,
  live: readonly { id: string; status: string }[]
): WorkflowRunDeleteRefusedError {
  const runs = live.map(run => `${run.id} (${run.status})`).join(', ');
  return new WorkflowRunDeleteRefusedError(
    `Cannot delete workflow run ${runId}: its sub-runs have not ended: ${runs}. Cancel or abandon them (archon workflow cancel|abandon <run-id>), or wait for them to end, then delete it.`
  );
}

/**
 * The command that starts run `runId` again from its record: with no workflow name,
 * `workflow run --supersedes` takes the workflow, message, inputs and item from the record.
 * The line holds only the run id, so it pastes unchanged into any shell. Every refusal and
 * advice that names a restart builds it here.
 */
export const supersedesCommand = (runId: string): string =>
  `archon workflow run --supersedes ${runId}`;

/**
 * What to do with run `runId` in `status` once its checkout is gone. A `workflow:` sub-run
 * restarted alone would run outside its parent, and a resumed parent does not move it: it
 * waits on a paused child again, and a failed child meets the same refusal. So the parent is
 * ended and restarted.
 */
export function checkoutGoneAdvice(
  runId: string,
  status: WorkflowRunStatus,
  parentRunId: string | null
): string {
  if (parentRunId !== null)
    return `It is a workflow: sub-run, and resuming its parent does not continue it. If the checkout is gone, end the parent with archon workflow abandon ${parentRunId}, then start it again from its record with: ${supersedesCommand(parentRunId)} (if the parent is a sub-run too, do this with the top run)`;
  const restart = supersedesCommand(runId);
  return status === 'failed'
    ? `If the checkout is gone, start the run again from its record with: ${restart}`
    : `If the checkout is gone, end it with archon workflow abandon ${runId}, then start it again from its record with: ${restart}`;
}

/**
 * `resumeWorkflowRun` or `recoverCancelledFanOutRun` refused a run because the worktree it
 * runs in was released: no record of its checkout is active (`gone`), or one is being
 * removed, a claim that may still clear and leave the checkout in place. Nothing was written
 * and the run keeps `status`. Unlike `PendingClaimRefusedError`, the caller must not fail the
 * run again.
 * The store cannot see whether the checkout's directory survived, so the message says when a
 * retry can work and, for the run's status, what to do otherwise: `--supersedes` takes only
 * an ended run, so a paused or running one is abandoned first, and a sub-run belongs to its
 * parent.
 */
export class ResumeCheckoutReleasedError extends Error {
  /**
   * The restart the message names: the run's own, or for a sub-run its parent's, which is
   * ended first (the message says so). Never the sub-run's own: alone it runs outside its parent.
   */
  public readonly restartCommand: string;

  constructor(
    public readonly runId: string,
    public readonly status: WorkflowRunStatus,
    public readonly gone: boolean,
    parentRunId: string | null
  ) {
    super(
      (gone
        ? `Run ${runId} cannot resume: the worktree it runs in was removed. It stays ${status}. `
        : `Run ${runId} cannot resume: the worktree it runs in is being removed. It stays ${status}. ` +
          'Resuming again can work if the removal fails and leaves its checkout in place. ') +
        checkoutGoneAdvice(runId, status, parentRunId)
    );
    this.name = 'ResumeCheckoutReleasedError';
    this.restartCommand = supersedesCommand(parentRunId ?? runId);
  }
}

/**
 * An automatic claim refused a run that holds a failure whose outcome is unknown (`nodes`, from
 * `liveUnknownOutcomes`): nothing continues such a run by itself. Nothing was written; an
 * operator's resume by hand still claims it.
 */
export class ResumeOutcomeUnknownError extends Error {
  constructor(
    public readonly runId: string,
    public readonly status: WorkflowRunStatus,
    public readonly nodes: readonly string[]
  ) {
    const named = nodes.map(node => `'${node}'`).join(', ');
    super(
      `Run ${runId} is not continued by itself: the outcome of node${nodes.length === 1 ? '' : 's'} ${named} is unknown. ` +
        `It stays ${status}. Check what ${nodes.length === 1 ? 'it' : 'they'} did, then resume it by hand with ` +
        `archon workflow resume ${runId}, or abandon it with archon workflow abandon ${runId}.`
    );
    this.name = 'ResumeOutcomeUnknownError';
  }
}

/**
 * A resume refused a run whose working path does not exist on this host. Unlike
 * `ResumeCheckoutReleasedError`, no record says it was removed: the directory is simply gone.
 * Nothing was written and the run keeps `status`.
 */
export class ResumeCheckoutMissingError extends Error {
  /** The restart the message names, as `ResumeCheckoutReleasedError.restartCommand`. */
  public readonly restartCommand: string;

  constructor(
    public readonly runId: string,
    public readonly path: string,
    status: WorkflowRunStatus,
    parentRunId: string | null
  ) {
    super(
      `Run ${runId} cannot resume: its working path no longer exists: ${path}. It stays ${status}. ` +
        checkoutGoneAdvice(runId, status, parentRunId)
    );
    this.name = 'ResumeCheckoutMissingError';
    this.restartCommand = supersedesCommand(parentRunId ?? runId);
  }
}

/**
 * Refuse to resume `run` when its recorded working path is gone, before anything claims it.
 * Only absence refuses; any other stat failure (a permission error, a symlink loop) is the
 * operator's to fix and is thrown as it is.
 */
export function assertResumeCheckoutExists(
  run: Pick<WorkflowRun, 'id' | 'status' | 'working_path' | 'parent_run_id'>
): void {
  if (!run.working_path || existsSync(run.working_path)) return;
  // `existsSync` is false for any failure; only a stat tells absence from a denied read.
  try {
    statSync(run.working_path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    throw new ResumeCheckoutMissingError(run.id, run.working_path, run.status, run.parent_run_id);
  }
}

/**
 * A hold or allow write refused before anything was written, with the code a caller acts on:
 * `allowed` (a hold on a scope an allow opens), `held` (an allow on a scope that is held itself)
 * or `not_held` (an allow on a scope no broader hold keeps).
 */
export class HoldRefusedError extends Error {
  constructor(
    readonly code: 'allowed' | 'held' | 'not_held',
    message: string
  ) {
    super(message);
    this.name = 'HoldRefusedError';
  }
}
