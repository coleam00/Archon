import type { RunNodeState } from '../primitives/event';

/** How a step reads on the run page: the engine's state, or what the run makes of it. */
export type NodeLook = RunNodeState['state'] | 'waiting' | 'not finished';

/**
 * The one place that decides how a step reads, for the log and the graph. `waiting`: the paused
 * run waits at the step. The engine's state is not changed: it reports a step that was executing
 * or suspended when its run ended as `running`, because nothing recorded an end, and that step
 * is not finished. A resume runs it again, and then the run has not ended and it reads `running`.
 */
export function nodeLook(
  state: RunNodeState['state'],
  { waiting, ended }: { waiting: boolean; ended: boolean }
): NodeLook {
  if (waiting) return 'waiting';
  return state === 'running' && ended ? 'not finished' : state;
}
