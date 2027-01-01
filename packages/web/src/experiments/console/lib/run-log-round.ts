import type { LoopRound, NodeTransitionEvent, RoundPath } from '../primitives/event';
import { toUtcMs } from './format';
import { isWithin } from './loop-rounds';
import { stepHasText, type ProviderEventRecord } from './provider-events';
import type { RunLogInput } from './run-log';

type RoundNodes = ReadonlyMap<string, LoopRound['nodes'][number]>;

/**
 * The steps the round reached, by step name. A step of a loop inside this round has one state
 * per round there; the newest is shown.
 */
function nodesOf(loopRounds: readonly LoopRound[], round: RoundPath): RoundNodes {
  const reached = loopRounds
    .filter(r => isWithin(r.loop_group_path, round))
    .flatMap(r => r.nodes)
    .sort((a, b) => (a.started_at ?? '').localeCompare(b.started_at ?? ''));
  return new Map(reached.map(node => [node.node_id, node]));
}

/** Whether a time falls in the round: from its first transition to its last, or on while it runs. */
function timeTest(
  transitions: readonly NodeTransitionEvent[],
  nodes: RoundNodes
): (timestamp: string) => boolean {
  const times = transitions.map(e => toUtcMs(e.timestamp));
  const start = Math.min(...times);
  const running = [...nodes.values()].some(n => n.state === 'running');
  const end = running ? Infinity : Math.max(...times);
  return timestamp => toUtcMs(timestamp) >= start && toUtcMs(timestamp) <= end;
}

/**
 * The part of a run that belongs to one round of a loop. A transition names its round, and a
 * provider event names the attempt that a transition does. What names neither belongs to the
 * round by time, as the node filter places it.
 */
export function narrowToRound(run: RunLogInput, round: RoundPath): RunLogInput {
  const nodes = nodesOf(run.loopRounds, round);
  const inRound = (e: NodeTransitionEvent): boolean => isWithin(e.loopPath, round);
  const transitions = run.events.filter(e => e.kind === 'node_transition');
  const duringRound = timeTest(transitions.filter(inRound), nodes);
  const attempts = new Map(transitions.map(e => [e.attemptId, inRound(e)]));
  // A record that names no attempt is placed by time, whatever a transition without one says.
  attempts.delete(null);

  const providerEvents = new Map<string, ProviderEventRecord[]>();
  for (const [step, records] of run.providerEvents) {
    if (!nodes.has(step)) continue;
    providerEvents.set(
      step,
      // An attempt no transition names yet is placed by time, like a record that names none.
      records.filter(r => attempts.get(r.attemptId) ?? duringRound(r.observedAt))
    );
  }

  return {
    ...run,
    nodes: [...nodes.values()],
    events: run.events.filter(e =>
      e.kind === 'node_transition' ? inRound(e) : duringRound(e.timestamp)
    ),
    providerEvents,
    messages: run.messages.filter(
      m =>
        duringRound(m.timestamp) &&
        // The copy of text another round's events may hold: a relay names no round.
        (m.nodeText === null ||
          (nodes.has(m.nodeText.stepName) && !stepHasText(run.providerEvents, m.nodeText.stepName)))
    ),
  };
}
