import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { resumeRefusalOf, type ResumeRefusal } from '@archon/core/operations/workflow-operations';
import { RunLiveOwnerAlreadyOwnedError } from '@archon/core/services/run-live-owner';
import { deadlineWaitCursor, resumeCursorMatches } from '@archon/workflows/store';
import {
  pendingWorkflowWaitDeadline,
  workflowWaitStepName,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import {
  pausedUsageLimitWait,
  workflowWaitDue,
  type WorkflowDeadlineWaitContext,
} from '@archon/workflows/schemas/run-wait';
import { getLog, resolveDiscoveryCwdForCodebase, type WorkflowRunOptions } from './workflow-shared';

/**
 * The durable cursor of a wait that this run's own process must wake. `attention`
 * waits are excluded at the source: an answer continues them, and only a wake pass records
 * the expiry of one with a deadline.
 */
export interface DurableWaitCursor {
  stepName: string;
  cursor: ReturnType<typeof deadlineWaitCursor>;
  /** The wait as last read: `workflowWaitDue` says whether it is due. */
  context: WorkflowDeadlineWaitContext;
}

/** A run this process should resume itself once its wait comes due. */
export interface PendingWaitContinuation {
  run: WorkflowRun;
  wait: DurableWaitCursor;
}

/**
 * Read the wait this process owns off a run row, if any.
 *
 * `undefined` means the run is not paused on a time, event or usage-limit wait — a terminal
 * run, or an `attention` wait, which this process does not wake.
 */
export function pendingDurableWait(run: WorkflowRun): DurableWaitCursor | undefined {
  const wait = pendingWorkflowWaitDeadline(run);
  if (!wait) return undefined;
  return {
    stepName: workflowWaitStepName(wait),
    cursor: deadlineWaitCursor(wait),
    context: wait,
  };
}

/**
 * How soon a waiting process notices that another host moved or released its run, or that a
 * switch of credential default released the usage limit it waits on.
 */
export const WAIT_CONTINUATION_POLL_MS = 5_000;

/**
 * Whether the store lists `run` as due for a wake pass now. It owns that rule, including when a
 * refused continuation may be tried again.
 */
export async function listedAsDue(host: WorkflowHost, run: WorkflowRun): Promise<boolean> {
  try {
    // The whole list: this run could sit past the default page. `Date.now()` is the clock the
    // callers judge the wait's deadline by.
    const due = await host.deps.store.listDueWorkflowContinuations(
      new Date(Date.now()),
      Number.MAX_SAFE_INTEGER
    );
    return due.some(({ id }) => id === run.id);
  } catch (error) {
    // This process may be the run's only waker, so a failed read must not end its wait. The next
    // poll asks again.
    getLog().warn({ err: error as Error, runId: run.id }, 'cli.due_continuations_read_failed');
    return false;
  }
}

/**
 * Whether the store lists `run` as due although its usage-limit wait is before its reset: a
 * switch of credential default released the limit. Any other run is answered without a read.
 */
async function usageLimitReleasedEarly(host: WorkflowHost, run: WorkflowRun): Promise<boolean> {
  return pausedUsageLimitWait(run) !== undefined && (await listedAsDue(host, run));
}

/**
 * Sleep until this run's wait is due, then let the caller resume it: its deadline passed, its
 * event was signaled, or a switch of credential default released its usage limit.
 *
 * The row is re-read every poll rather than trusting the cursor copied at pause
 * time: `archon serve`'s scan, an operator's `resume`/`resignal`/`abandon`, or a
 * crash can move or end the wait. A superseded cursor stops the loop instead of
 * executing a run this process no longer owns; the resume's own compare-and-swap
 * is the final guard.
 */
export async function awaitDurableWaitDeadline(
  host: WorkflowHost,
  runId: string,
  wait: DurableWaitCursor
): Promise<'resume' | 'stop'> {
  let context = wait.context;
  while (!workflowWaitDue(context, Date.now())) {
    const remainingMs = Date.parse(context.resumeAt) - Date.now();
    await new Promise<void>(resolve =>
      setTimeout(resolve, Math.min(remainingMs, WAIT_CONTINUATION_POLL_MS))
    );
    const latest = await host.deps.store.getWorkflowRun(runId);
    const next = latest === null ? undefined : pendingDurableWait(latest);
    if (
      !latest ||
      !next ||
      next.stepName !== wait.stepName ||
      !resumeCursorMatches(latest, wait.cursor)
    ) {
      return 'stop';
    }
    // Only now: the due list names a run, not which of its waits.
    if (await usageLimitReleasedEarly(host, latest)) return 'resume';
    context = next.context;
  }
  return 'resume';
}

/** The invocation parameters of one continuation attempt, in `executeResumedRun`'s shape. */
export interface WaitResumeAttempt {
  cwd: string;
  workflowName: string;
  userMessage: string;
  options: WorkflowRunOptions;
}

/** Mirror `continueResumedRun`'s continuation options for a container run this process owns. */
export async function buildWaitResumeAttempt(
  host: WorkflowHost,
  run: WorkflowRun,
  wait: DurableWaitCursor
): Promise<WaitResumeAttempt> {
  if (!run.working_path) {
    throw new Error(
      `Workflow run '${run.id}' has no working path recorded.\n` +
        'Cannot determine where to resume. The run may be too old.'
    );
  }
  const discoveryCwd = run.codebase_id
    ? await resolveDiscoveryCwdForCodebase(host, run.id, run.codebase_id)
    : undefined;
  return {
    cwd: run.working_path,
    workflowName: run.workflow_name,
    userMessage: run.user_message ?? '',
    options: {
      continuationRun: run,
      continuationCursor: wait.cursor,
      codebaseId: run.codebase_id ?? undefined,
      discoveryCwd,
    },
  };
}

/**
 * Whether `refusal`, met by the wait loop's own continuation of run `ownWaitRunId`, means another
 * actor took that run between segments, so this process says so and stops instead of reporting
 * a failure. The loop released the run while it slept, so any of these counts:
 *
 * - `already_continuing`: another process won the claim and the row is `running`;
 * - a lost claim on that run at any status: another actor completed, failed,
 *   cancelled or re-paused it after this loop's last poll. The poll returns `'stop'` for the
 *   same moved row, and the loop must exit the same way whichever of the two notices first;
 * - a collision on that run's live-owner endpoint: another process, typically serve's wake,
 *   holds the run this loop let go.
 *
 * Only the own-wait loop asks. A first attempt is a resume the operator asked for: its
 * refusal must reach the launcher's receipt, because nothing tells this process that the
 * endpoint's holder is executing the run rather than exiting after a pause (#7638).
 */
export function takenOver(refusal: ResumeRefusal, ownWaitRunId: string): boolean {
  return (
    refusal.kind === 'already_continuing' ||
    refusal.kind === 'live_owner' ||
    (refusal.kind === 'not_resumable' && refusal.lostClaim?.runId === ownWaitRunId)
  );
}

/** Say that another process took the run; else this one reads as a resume that stopped midway. */
export function reportTakenOver(
  run: Pick<WorkflowRun, 'id' | 'workflow_name'>,
  refusal: ResumeRefusal
): void {
  getLog().info(
    { runId: run.id, workflowName: run.workflow_name },
    'cli.wait_continuation_superseded'
  );
  console.log(refusal.message);
}

/** The refusal in the cause chain of a container run's attempt that says it was `takenOver`. */
export function supersedingRefusal(
  error: unknown,
  ownWaitRunId: string
): ResumeRefusal | undefined {
  const MAX_CAUSE_DEPTH = 5;
  for (let current: unknown = error, depth = 0; current instanceof Error; depth += 1) {
    const refusal = resumeRefusalOf(current);
    const anotherRun =
      current instanceof RunLiveOwnerAlreadyOwnedError && current.runId !== ownWaitRunId;
    if (refusal !== undefined && !anotherRun && takenOver(refusal, ownWaitRunId)) return refusal;
    if (depth >= MAX_CAUSE_DEPTH) return undefined;
    current = current.cause;
  }
  return undefined;
}
