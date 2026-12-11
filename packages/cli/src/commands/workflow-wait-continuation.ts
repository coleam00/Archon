import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { resumeRefusalOf, type ResumeRefusal } from '@archon/core/operations/workflow-operations';
import { deadlineWaitCursor, resumeCursorMatches } from '@archon/workflows/store';
import {
  pendingWorkflowWaitDeadline,
  workflowWaitStepName,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import {
  destinationCorrelationId,
  resolveDiscoveryCwdForCodebase,
  type RunDestination,
  type WorkflowRunOptions,
} from './workflow-shared';

/**
 * The durable cursor of a wait that this run's own process must wake. `attention`
 * waits are excluded at the source: they are a decision, not a deadline.
 */
export interface DurableWaitCursor {
  stepName: string;
  cursor: ReturnType<typeof deadlineWaitCursor>;
  signaled: boolean;
}

/** A run this process should resume itself once its wait's deadline arrives. */
export interface PendingWaitContinuation {
  run: WorkflowRun;
  wait: DurableWaitCursor;
  /**
   * The platform conversation the first attempt ran under. Threaded into every
   * continuation so the resumed segment's dispatch and result card stay in the run's
   * original thread instead of generating a second conversation. An origin-free run
   * stays headless.
   */
  destination: RunDestination;
}

/**
 * Read the wait this process owns off a run row, if any.
 *
 * `undefined` means the run is not paused on a time, event or usage-limit wait — a terminal
 * run, a gate, or an `attention` wait, none of which has a deadline to enforce.
 */
export function pendingDurableWait(run: WorkflowRun): DurableWaitCursor | undefined {
  const wait = pendingWorkflowWaitDeadline(run);
  if (!wait) return undefined;
  return {
    stepName: workflowWaitStepName(wait),
    cursor: deadlineWaitCursor(wait),
    signaled: wait.kind === 'event' && wait.signaledAt !== undefined,
  };
}

/** How soon a sleeping owner notices that another host moved or released its run. */
const WAIT_CONTINUATION_POLL_MS = 5_000;

/**
 * Sleep until this run's wait is due, then let the caller resume it.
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
  if (wait.signaled) return 'resume';
  for (;;) {
    const remainingMs = Date.parse(wait.cursor.resumeAt) - Date.now();
    if (remainingMs <= 0) return 'resume';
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
    if (next.signaled) return 'resume';
  }
}

/** The invocation parameters of one continuation attempt, in `workflowRunCommand`'s shape. */
export interface WaitResumeAttempt {
  cwd: string;
  workflowName: string;
  userMessage: string;
  options: WorkflowRunOptions;
}

/** Mirror `workflowResumeCommand`'s continuation options for a run this process owns. */
export async function buildWaitResumeAttempt(
  host: WorkflowHost,
  run: WorkflowRun,
  destination: RunDestination,
  wait: DurableWaitCursor
): Promise<WaitResumeAttempt> {
  if (!run.working_path) {
    throw new Error(
      `Workflow run '${run.id}' has no working path recorded.\n` +
        'Cannot determine where to resume. The run may be too old.'
    );
  }
  const discoveryCwd = run.codebase_id
    ? await resolveDiscoveryCwdForCodebase(host, run.id, run.codebase_id, 'resume')
    : undefined;
  return {
    cwd: run.working_path,
    workflowName: run.workflow_name,
    userMessage: run.user_message ?? '',
    options: {
      continuationRun: run,
      continuationCursor: wait.cursor,
      resume: true,
      codebaseId: run.codebase_id ?? undefined,
      ...(destination.kind === 'conversation'
        ? { conversationId: destinationCorrelationId(destination) }
        : {}),
      discoveryCwd,
    },
  };
}

/**
 * The refusal in a resume attempt's cause chain that means another actor took the run, so
 * this process says so and stops instead of reporting a failure.
 *
 * `already_continuing` always counts: another process won the claim or holds the endpoint.
 *
 * `ownWaitRunId` names the run whose durable wait this process's own loop is continuing (none
 * on the first attempt). For that continuation, a lost compare-and-swap on that run at any
 * status also counts: another actor completed, failed, cancelled or re-paused the run after
 * this loop's last poll. The poll returns `'stop'` for the same moved row, and the loop must
 * exit the same way whichever of the two notices first. An attempt the operator asked for
 * (a fresh run, a hand `workflow resume`, an approve) has no own wait: a claim lost to a
 * cancel, failure or completion leaves nothing continuing it, so it stays an error.
 */
export function supersedingRefusal(
  error: unknown,
  ownWaitRunId?: string
): ResumeRefusal | undefined {
  const MAX_CAUSE_DEPTH = 5;
  for (let current: unknown = error, depth = 0; current instanceof Error; depth += 1) {
    const refusal = resumeRefusalOf(current);
    if (refusal?.kind === 'already_continuing') return refusal;
    if (
      ownWaitRunId !== undefined &&
      refusal?.kind === 'not_resumable' &&
      refusal.lostClaim?.runId === ownWaitRunId
    )
      return refusal;
    if (depth >= MAX_CAUSE_DEPTH) return undefined;
    current = current.cause;
  }
  return undefined;
}
