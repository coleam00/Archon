/**
 * Why a run is paused, recorded in run metadata by the same write that pauses it
 * (`PAUSE_CAUSE_METADATA_KEY`). Resume reads it to tell a run that paused at a node that
 * waits on purpose from one that paused because something failed: the earlier pause
 * contexts (`approval`, `wait`, `source_release`) can outlive the pause they belonged to,
 * so they cannot answer that question. Failing a run removes the key.
 *
 * `operator` is an operator's pause (`archon workflow pause`), taken before the
 * next node, loop round or list item. It asks nothing and continues only on an explicit resume.
 */
import { z } from 'zod';
import { readSourceRelease } from './run-metadata';
import { runStopRequest } from './run-stop-request';
import type { WorkflowRun, WorkflowWaitContext } from './workflow-run';

export const PAUSE_CAUSE_METADATA_KEY = 'pause_cause';

export const pauseCauseSchema = z.enum([
  'wait',
  // Written by older versions at an approval gate, which 0.20 removed.
  'gate',
  'child',
  'quota',
  'source_release',
  'operator',
]);
export type PauseCause = z.infer<typeof pauseCauseSchema>;

/**
 * The cause a wait pause records: a provider-limit wait is a failure, a children wait is
 * blocked on sub-runs, every other wait is not.
 */
export function pauseCauseOfWait(wait: WorkflowWaitContext): PauseCause {
  if (wait.kind === 'quota') return 'quota';
  return wait.kind === 'children' ? 'child' : 'wait';
}

/**
 * The recorded cause, or undefined when the run carries none (paused by an older binary,
 * or never paused) or one this binary does not know.
 */
export function readPauseCause(
  metadata: Record<string, unknown> | undefined
): PauseCause | undefined {
  const parsed = pauseCauseSchema.safeParse(metadata?.[PAUSE_CAUSE_METADATA_KEY]);
  return parsed.success ? parsed.data : undefined;
}

/** True when an operator paused the run (`archon workflow pause`) and it is still paused. */
export function isOperatorPaused(
  run: Pick<WorkflowRun, 'status'> & { metadata?: Record<string, unknown> }
): boolean {
  return run.status === 'paused' && readPauseCause(run.metadata) === 'operator';
}

/**
 * True when a paused run's `approval` and `wait` contexts do not describe its current
 * pause. A source release and an operator pause leave the earlier contexts on the row, so
 * any gate or wait beside them is history, and no reader may answer or continue it. So is the
 * wait of a run asked to stop: answering or continuing it would undo the cancel.
 *
 * Recording an event that arrived is the exception. It refuses only a run asked to stop
 * (`signalableEventWait`), because an operator pause or a source release keeps the wait for later.
 */
export function pauseContextsAreHistory(run: Pick<WorkflowRun, 'status' | 'metadata'>): boolean {
  return (
    readSourceRelease(run.metadata) !== undefined ||
    isOperatorPaused(run) ||
    runStopRequest(run) !== undefined
  );
}
