/**
 * What moves a run on whose owner is gone: the one rule, why it is stuck, and the sentence that
 * names its commands. Whoever finds a run's owner gone and says what to do asks here, so none
 * offers a resume that undoes a requested cancel. Archon ends no such run by itself.
 */
import { CLI_WORKFLOW_SURFACE, spellRunCommand, type WorkflowCommandSurface } from './deps';
import { runStopRequest, type RunStopRequest } from './schemas/run-stop-request';
import type { WorkflowRun, WorkflowRunStatus } from './schemas/workflow-run';
import { executeStartCommand } from './start-commands';

/** A run whose owner is gone, as far as its moves depend on it. */
export interface OwnerLostRun {
  id: string;
  status: WorkflowRunStatus;
  stopRequested?: RunStopRequest;
  /** Set for an admitted start that nobody runs. */
  start?: { requestId: string; hostId: string };
}

/** One way on; executing a start names the start rather than the run. */
export type OwnerLostMove =
  { move: 'execute'; requestId: string; hostId: string } | { move: 'resume' | 'abandon' };

export function ownerLostRun(run: WorkflowRun): OwnerLostRun {
  const stopRequested = runStopRequest(run);
  return {
    id: run.id,
    status: run.status,
    ...(stopRequested === undefined ? {} : { stopRequested }),
  };
}

export function ownerLostMoves(
  run: Pick<OwnerLostRun, 'status' | 'stopRequested' | 'start'>
): readonly OwnerLostMove[] {
  if (run.start !== undefined)
    return [
      { move: 'execute', requestId: run.start.requestId, hostId: run.start.hostId },
      { move: 'abandon' },
    ];
  // Resuming would undo the stop it was asked for.
  if (run.stopRequested !== undefined) return [{ move: 'abandon' }];
  // A pending sub-run never started, so there is nothing to resume.
  if (run.status === 'pending') return [{ move: 'abandon' }];
  return [{ move: 'resume' }, { move: 'abandon' }];
}

/** When a run that was asked to stop can be ended: what its gone executor started may still run. */
export const OWNER_LOST_ABANDON_WHEN = 'once its processes are gone';

/** Why the run is stuck, as a clause without commands. */
export function ownerLostReason(run: Omit<OwnerLostRun, 'id'>): string {
  if (run.start !== undefined) return 'admitted but not started, and no process runs it';
  // The executor that would record the cancel is gone: only abandon ends the run.
  if (run.stopRequested !== undefined)
    return `stop requested at ${run.stopRequested.at}, but no live owner carries it out`;
  return run.status === 'pending'
    ? 'never started, and the process that made it is gone'
    : `${run.status} but its owner is gone`;
}

/** The moves of `run` with their commands for `surface`, as a clause that starts in lower case. */
export function ownerLostMovesText(
  run: OwnerLostRun,
  surface: WorkflowCommandSurface = CLI_WORKFLOW_SURFACE
): string {
  return ownerLostMoves(run)
    .map(move => moveText(run, move, surface))
    .join(', or ');
}

/** The sub-run a waiting run's surface names, when that one's process is what is gone. */
export function waitsOnLostText(lost: Pick<OwnerLostRun, 'id' | 'status'>): string {
  return `waits on its sub-run ${lost.id}, which is ${lost.status}`;
}

function moveText(run: OwnerLostRun, move: OwnerLostMove, surface: WorkflowCommandSurface): string {
  switch (move.move) {
    case 'execute':
      return `start it: ${executeStartCommand(move.requestId, move.hostId)}`;
    case 'resume':
      return `continue it: ${spellRunCommand(surface, 'resume', run.id)}`;
    case 'abandon': {
      const when = run.stopRequested === undefined ? '' : ` ${OWNER_LOST_ABANDON_WHEN}`;
      return `end it${when}: ${spellRunCommand(surface, 'abandon', run.id)}`;
    }
  }
}
