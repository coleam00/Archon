import { readContinuationGiveUp, type ContinuationGiveUp } from './schemas/continuation-give-up';
import type { RunRecord } from './schemas/restart-from';
import { isOperatorPaused } from './schemas/pause-cause';
import { runStopRequest } from './schemas/run-stop-request';
import {
  queuedRunAttention,
  runAttention,
  type QueuedRunAttention,
  type WorkflowRun,
} from './schemas/workflow-run';
import { resumeCursorMatches } from './store/continuation-cursors';
import { checkoutGoneAdvice } from './store/errors';
import { CLI_WORKFLOW_SURFACE, spellRunCommand, type WorkflowCommandSurface } from './deps';

/**
 * A paused run a continuation host stopped resuming: for a checkout that is gone, until a
 * resume clears the record; for an unreadable source, while it is still at the continuation
 * the host gave up on (`readContinuationGiveUp`), since a later pause makes that record inert.
 * The queue's item is spelled for the CLI; a view of the run passes its own `surface`, which
 * changes only the text of an unreadable source. `parent` as `startAgainAdvice` takes it.
 */
export function givenUpAttention(
  run: WorkflowRun,
  parent: RunRecord | undefined,
  surface: WorkflowCommandSurface = CLI_WORKFLOW_SURFACE
): Extract<QueuedRunAttention, { kind: 'unreadable' }> | undefined {
  const givenUp = openGiveUp(run);
  if (givenUp === undefined) return undefined;
  const advice =
    givenUp.reason === 'checkout_gone'
      ? checkoutGoneAdvice(run, parent).text
      : `${RESUME_WHERE_READABLE} with ${spellRunCommand(surface, 'resume', run.id)}, or abandon it with ${spellRunCommand(surface, 'abandon', run.id)}.`;
  return {
    kind: 'unreadable',
    runId: run.id,
    reason: 'continuation_given_up',
    detail: `${givenUpFact(givenUp)}. ${advice}`,
  };
}

/**
 * What the row of `run` puts in the attention queue, without a store: that a host gave up on it,
 * else its pause or its stalls. Undefined for a run asked to stop, whose waits are withdrawn. A
 * new fact a row records about what its run needs joins here, for the queue, every view and
 * `workflow wait`. `parent` as `startAgainAdvice` takes it.
 */
export function rowQueuedAttention(
  run: WorkflowRun,
  parent: RunRecord | undefined
): QueuedRunAttention | undefined {
  return runStopRequest(run) === undefined
    ? (givenUpAttention(run, parent) ?? queuedRunAttention(run))
    : undefined;
}

/**
 * Whether a live run goes no further until a person acts: it waits for an answer, an operator
 * paused it, or nothing can read or will continue it. A usage limit, a time or an event wait, and
 * an answered question end by themselves. A run blocked on sub-runs waits for a person when every
 * live one of them does; `liveRun` gives a live run by its id.
 */
export function waitsForOperator(
  run: OperatorWaitRun,
  liveRun: (id: string) => OperatorWaitRun | undefined
): boolean {
  if (run.status !== 'paused' || runStopRequest(run) !== undefined) return false;
  if (openGiveUp(run) !== undefined || isOperatorPaused(run)) return true;
  const attention = runAttention(run);
  if (attention?.kind !== 'blocked_on_children')
    return attention?.kind === 'attention' || attention?.kind === 'unreadable';
  const children = attention.childRunIds.flatMap(id => liveRun(id) ?? []);
  return children.length > 0 && children.every(child => waitsForOperator(child, liveRun));
}

/** What `waitsForOperator` reads of a run. */
type OperatorWaitRun = Pick<WorkflowRun, 'id' | 'status' | 'metadata'>;

/** What `givenUpAttention` says of `run`, without commands; undefined when it says nothing. */
export function givenUpCause(run: WorkflowRun, parent: RunRecord | undefined): string | undefined {
  const givenUp = openGiveUp(run);
  if (givenUp === undefined) return undefined;
  const advice =
    givenUp.reason === 'checkout_gone'
      ? checkoutGoneAdvice(run, parent, { commands: false }).text
      : RESUME_WHERE_READABLE;
  return `${givenUpFact(givenUp)}. ${advice}`;
}

const RESUME_WHERE_READABLE = 'Resume it on a host that can read it';

/** The give-up that still holds for `run`. */
function openGiveUp(run: Pick<WorkflowRun, 'status' | 'metadata'>): ContinuationGiveUp | undefined {
  const givenUp = run.status === 'paused' ? readContinuationGiveUp(run.metadata) : undefined;
  return givenUp === undefined ||
    givenUp.reason === 'checkout_gone' ||
    resumeCursorMatches(run, givenUp.cursor)
    ? givenUp
    : undefined;
}

function givenUpFact({ reason, path, at, attempts }: ContinuationGiveUp): string {
  const where = path ?? 'path unavailable';
  return reason === 'checkout_gone'
    ? `the worktree it runs in (${where}) was removed, so no host resumes it; the wake stopped at ${at}`
    : `a host stopped resuming it after ${String(attempts)} failed reads of its frozen workflow source (${where}) at ${at}`;
}
