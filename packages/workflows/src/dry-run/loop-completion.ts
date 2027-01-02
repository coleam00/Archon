import { exhaustionVerdict, loopCompletedNotice } from '../dag/nodes/loop/completion';
import type { LoopGroupNode } from '../schemas';
import type { LoopCheck } from './schemas';

/** What the dry run can conclude about one simulated iteration. */
export type SimulatedCompletion =
  { kind: 'assumed' } | { kind: 'bash' } | { kind: 'incomplete'; check: LoopCheck };

/**
 * How a loop that ran out of rounds ends, decided and worded by the run, and how its last
 * executed check exited.
 */
export function exhaustedLoop(
  node: LoopGroupNode,
  lastCheck: LoopCheck | undefined
): { completes: boolean; reason: string } {
  const { max_iterations: limit } = node.loop_group;
  const verdict = exhaustionVerdict(node, { startIteration: 1, iterationLimit: limit });
  const completes = verdict.kind === 'complete';
  const said = completes
    ? loopCompletedNotice(node, verdict.iterations, verdict.exhaustedAt)
    : verdict.message;
  const exit = lastCheck && ` (until_bash last exited ${String(lastCheck.exitCode)})`;
  return { completes, reason: `${said}${exit ?? ''}` };
}

/** Trace reason for a round that finished its loop. */
export function completionReason(
  completion: Exclude<SimulatedCompletion, { kind: 'incomplete' }>,
  iterations: number
): string {
  const n = String(iterations);
  return completion.kind === 'bash'
    ? `until_bash completed after ${n} iteration(s)`
    : `assumed complete after ${n} iteration(s) — 'until_bash' is not executed in a dry run`;
}
