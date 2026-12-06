import { readContinuationGiveUp } from './schemas/continuation-give-up';
import type { QueuedRunAttention, WorkflowRun } from './schemas/workflow-run';
import { resumeCursorMatches } from './store/continuation-cursors';
import { checkoutGoneAdvice } from './store/errors';

/**
 * A paused run a continuation host stopped resuming: for a checkout that is gone, until a
 * resume clears the record; for an unreadable source, while it is still at the continuation
 * the host gave up on (`readContinuationGiveUp`), since a later pause makes that record inert.
 */
export function givenUpAttention(run: WorkflowRun): QueuedRunAttention | undefined {
  const givenUp = run.status === 'paused' ? readContinuationGiveUp(run.metadata) : undefined;
  if (givenUp === undefined) return undefined;
  if (givenUp.reason === 'checkout_gone')
    return {
      kind: 'unreadable',
      runId: run.id,
      reason: 'continuation_given_up',
      // A sub-run restarted alone would run outside its parent, so its parent is the one to act on.
      detail: `the worktree it runs in (${givenUp.path ?? 'path unavailable'}) was removed, so no host resumes it; the wake stopped at ${givenUp.at}. ${run.parent_run_id === null ? checkoutGoneAdvice(run.id, run.status) : `It is a workflow: sub-run; resume or abandon its parent ${run.parent_run_id} instead.`}`,
    };
  if (!resumeCursorMatches(run, givenUp.cursor)) return undefined;
  return {
    kind: 'unreadable',
    runId: run.id,
    reason: 'continuation_given_up',
    detail: `a host stopped resuming it after ${String(givenUp.attempts)} failed reads of its frozen workflow source (${givenUp.path ?? 'path unavailable'}) at ${givenUp.at}. Resume it on a host that can read it with archon workflow resume ${run.id}, or abandon it with archon workflow abandon ${run.id}.`,
  };
}
