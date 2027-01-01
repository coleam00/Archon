/**
 * Which rounds of a run belong to a loop, and which one a view shows. The engine records a
 * round under the path of loops around it (`loop_group_path`, outermost first), each named by
 * its own id, where the run graph names a loop by its step name. The two meet through the
 * nodes: a round is a loop's when the nodes it recorded are that loop's body.
 */
import type { LoopRound, RoundPath } from '../primitives/event';
import type { WorkflowGraphNode } from '../primitives/workflow-graph';
import { toUtcMs } from './format';

/** `path` is the round `outer`, or inside it. Every path is inside the empty one. */
export function isWithin(path: RoundPath, outer: RoundPath): boolean {
  return outer.every(
    (frame, depth) =>
      path[depth]?.groupId === frame.groupId && path[depth]?.iteration === frame.iteration
  );
}

export function isSameRound(a: RoundPath, b: RoundPath): boolean {
  return a.length === b.length && isWithin(a, b);
}

/** The loop's own rounds inside the round `enclosing`, in the order they first appeared. */
export function roundsOf(
  loopId: string,
  graphNodes: readonly Pick<WorkflowGraphNode, 'id' | 'loopGroup'>[],
  rounds: readonly LoopRound[],
  enclosing: RoundPath
): LoopRound[] {
  const body = new Set(graphNodes.filter(n => n.loopGroup === loopId).map(n => n.id));
  return rounds.filter(
    round =>
      round.loop_group_path.length === enclosing.length + 1 &&
      isWithin(round.loop_group_path, enclosing) &&
      round.nodes.some(n => body.has(n.node_id))
  );
}

function latestStart(round: LoopRound): number {
  return Math.max(
    ...round.nodes.map(n => (n.started_at === undefined ? -Infinity : toUtcMs(n.started_at)))
  );
}

/**
 * The round a loop shows: the chosen one when it is among `rounds` or inside one of them,
 * otherwise the current one. The current round is the last to start a step, which is not always
 * the last listed: a resumed run can start a loop again from round 1.
 */
export function shownRound(
  rounds: readonly LoopRound[],
  chosen: RoundPath | null
): LoopRound | null {
  const picked = rounds.find(r => chosen !== null && isWithin(chosen, r.loop_group_path));
  if (picked !== undefined) return picked;
  let current: LoopRound | null = null;
  for (const round of rounds) {
    if (current === null || latestStart(round) >= latestStart(current)) current = round;
  }
  return current;
}
