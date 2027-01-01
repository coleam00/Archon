import { exhaustionVerdict, loopCompletedNotice } from '../dag/loop-completion';
import type { LoopGroupNode, LoopNode } from '../schemas';
import type { LoopCompletionChannel } from '../schemas/loop';
import type { LoopCheck } from './schemas';

/** The completion channels a simulated loop may declare. */
export type LoopChannels = Pick<LoopNode['loop'], LoopCompletionChannel>;

/** What the dry run can conclude about one simulated iteration. */
export type SimulatedCompletion =
  | { kind: 'field' }
  | { kind: 'assumed' }
  | { kind: 'bash' }
  | { kind: 'incomplete'; check?: LoopCheck };

/**
 * How a loop that ran out of rounds ends, decided and worded by the run, and how its last
 * executed check exited.
 */
export function exhaustedLoop(
  node: LoopNode | LoopGroupNode,
  lastCheck: LoopCheck | undefined
): { completes: boolean; reason: string } {
  const { max_iterations: limit } = node.kind === 'loop' ? node.loop : node.loop_group;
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
  completion: SimulatedCompletion,
  control: LoopChannels,
  iterations: number
): string {
  const n = String(iterations);
  switch (completion.kind) {
    case 'field':
      return `'${control.until_field ?? ''}' is true after ${n} iteration(s)`;
    case 'bash':
      return `until_bash completed after ${n} iteration(s)`;
    default:
      return `assumed complete after ${n} iteration(s) — 'until_bash' is not executed in a dry run`;
  }
}
