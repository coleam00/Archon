import { runStopRequest } from '../schemas/run-stop-request';
import {
  readWorkflowWaitContext,
  workflowWaitStepName,
  type WorkflowEventWaitContext,
  type WorkflowNodeWaitContext,
  type WorkflowRun,
  type WorkflowWaitContext,
} from '../schemas/workflow-run';
import type { ObservabilityEventInput } from './event-types';

/**
 * Whether the stored wait is the exact occurrence `expected` names. A wait an older version
 * stored without a `pauseId` matches only a caller that read it without one.
 */
function sameWaitOccurrence(
  current: WorkflowWaitContext | undefined,
  expected: WorkflowNodeWaitContext
): boolean {
  if (current === undefined || current.kind === 'children') return false;
  return (
    current.kind === expected.kind &&
    current.nodeId === expected.nodeId &&
    current.pauseId === expected.pauseId &&
    waitCursor(current) === waitCursor(expected)
  );
}

function waitCursor(wait: WorkflowNodeWaitContext): string {
  return wait.kind === 'attention' ? wait.waitingSince : wait.resumeAt;
}

/**
 * The event wait `run` can still be signaled at: paused, not signaled yet, before its
 * deadline, and not asked to stop. It does not use `pauseContextsAreHistory`: a run its
 * operator paused, or one released for an unreadable source, keeps its wait and goes on
 * later, so an event that arrives meanwhile must be kept for it.
 */
export function signalableEventWait(
  run: Pick<WorkflowRun, 'status' | 'metadata'>,
  now: Date
): WorkflowEventWaitContext | undefined {
  if (run.status !== 'paused' || runStopRequest(run) !== undefined) return undefined;
  const wait = readWorkflowWaitContext(run.metadata.wait);
  return wait?.kind === 'event' &&
    wait.signaledAt === undefined &&
    Date.parse(wait.resumeAt) > now.getTime()
    ? wait
    : undefined;
}

/** One signal of an event wait, checked against the occurrence the caller read. */
export interface EventSignalWrite {
  wait: WorkflowEventWaitContext;
  payload?: unknown;
  now: Date;
}

/**
 * The wait `run` holds once `write` lands: the stored wait with the signal and its payload
 * added. Undefined, so nothing is written, when the wait was signaled already, is past its
 * deadline or is another occurrence, or when the run was asked to stop. An operator's pause
 * does not refuse it: the signal takes effect once the operator resumes the run. Every store
 * applies this inside its write transaction.
 */
export function signaledEventWait(
  run: Pick<WorkflowRun, 'status' | 'metadata'>,
  { wait: expected, payload, now }: EventSignalWrite
): WorkflowEventWaitContext | undefined {
  const wait = signalableEventWait(run, now);
  if (wait === undefined || wait.event !== expected.event || !sameWaitOccurrence(wait, expected))
    return undefined;
  return {
    ...wait,
    signaledAt: now.toISOString(),
    ...(payload === undefined ? {} : { payload }),
  };
}

/**
 * The audit row for a signal, written in the signal's transaction by every store. `wait` is
 * the wait as `signaledEventWait` left it.
 */
export function waitSignaledEvent(
  workflowRunId: string,
  wait: WorkflowEventWaitContext
): ObservabilityEventInput {
  return {
    workflow_run_id: workflowRunId,
    event_type: 'wait_signaled',
    step_name: workflowWaitStepName(wait),
    data: {
      event: wait.event,
      ...(wait.payload === undefined ? {} : { payload: wait.payload }),
    },
  };
}

/**
 * Whether `run` is running at exactly `wait`, so its finished wait may be removed. A stop
 * request does not refuse it: the wait node reads a refusal as lost ownership, which would
 * turn the finished wait of a stopping run into an error.
 */
export function sitsAtConsumableWait(
  run: Pick<WorkflowRun, 'status' | 'metadata'>,
  wait: WorkflowNodeWaitContext
): boolean {
  return (
    run.status === 'running' && sameWaitOccurrence(readWorkflowWaitContext(run.metadata.wait), wait)
  );
}
