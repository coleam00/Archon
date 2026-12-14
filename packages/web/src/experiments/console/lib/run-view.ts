import type { Run } from '../primitives/run';
import { lastActivityLabel, quietMinutes, runQuietMs } from './run-activity';
import { isRunLive } from './run-status';
import { runsOnlyCommands } from './step-model';

/**
 * Where an active run is in its workflow, as both run views say it. Read only from what
 * the run recorded: its steps when the list served progress, else the nodes it last
 * reported active.
 */
export type RunPosition =
  /** The run is live (`isRunLive`) and no step has left `pending`. */
  | { kind: 'starting' }
  /** One step is running; `index` is its 1-based place among `total` steps. */
  | { kind: 'step'; index: number; total: number; name: string }
  /** Two or more steps are running at once. */
  | { kind: 'parallel'; names: string[] }
  /** Steps have started but none is running right now. */
  | { kind: 'between'; done: number; total: number }
  /** The list served no progress for the run, only the nodes it reports active. */
  | { kind: 'nodes'; names: string[] };

/** A node as the run views name it: a queued one says which provider's slot it waits for. */
export function nodeLabel(run: Pick<Run, 'queuedNodes'>, nodeId: string): string {
  const queued = run.queuedNodes.find(node => node.node_id === nodeId);
  return queued === undefined ? nodeId : `${nodeId} (waiting for a ${queued.provider} slot)`;
}

export function runPosition(
  run: Pick<
    Run,
    'status' | 'waitingToStart' | 'ownerObservation' | 'progress' | 'activeNodes' | 'queuedNodes'
  >
): RunPosition | null {
  const label = (nodeId: string): string => nodeLabel(run, nodeId);
  const steps = run.progress?.steps;
  if (steps === undefined) {
    return run.activeNodes.length > 0 ? { kind: 'nodes', names: run.activeNodes.map(label) } : null;
  }
  // Only a live run is starting. A paused run, one still waiting to start, or one whose owner is
  // gone says where it is elsewhere: its status, its wait, why it has not started or stopped.
  if (steps.every(step => step.state === 'pending'))
    return isRunLive(run) ? { kind: 'starting' } : null;
  const running = steps.filter(step => step.state === 'running');
  const [only] = running;
  if (running.length === 1 && only !== undefined) {
    return {
      kind: 'step',
      index: steps.indexOf(only) + 1,
      total: steps.length,
      name: label(only.node_id),
    };
  }
  if (running.length > 1)
    return { kind: 'parallel', names: running.map(step => label(step.node_id)) };
  const done = steps.filter(step => step.state === 'completed').length;
  return { kind: 'between', done, total: steps.length };
}

/** What a running run's recent activity says, as both run views show it beside the time. */
export type RunActivity =
  /** Live, and has recorded nothing for long enough to flag (`runQuietMs`). */
  | { kind: 'quiet'; minutes: number }
  /** No step has started yet. */
  | { kind: 'starting' }
  /** Every running step is a shell command, which records nothing until it ends. */
  | { kind: 'command' }
  /** How long ago the run last recorded anything. */
  | { kind: 'active'; label: string };

export function runActivity(run: Run, now: number): RunActivity | null {
  if (run.status !== 'running') return null;
  const quietMs = runQuietMs(run, now);
  if (quietMs !== null) return { kind: 'quiet', minutes: quietMinutes(quietMs) };
  const progress = run.progress;
  if (progress == null) return null;
  if (runPosition(run)?.kind === 'starting') return { kind: 'starting' };
  if (progress.silent_by_design && runsOnlyCommands(progress.steps)) return { kind: 'command' };
  return progress.last_observed_at !== null
    ? { kind: 'active', label: lastActivityLabel(progress.last_observed_at, now) }
    : null;
}
