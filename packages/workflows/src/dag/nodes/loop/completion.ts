import { safeSendMessage } from '../../../platform-messages';
import type { LoopNode } from '../../../schemas';
import { getLog } from '../../log';
import type { RunLayersContext } from '../../run-context';

const UNMET = "without a passing 'until_bash' check";

/** How a loop that ran out of iterations unmet ends; the caller records it. */
export type ExhaustionVerdict =
  | { kind: 'complete'; iterations: number; exhaustedAt: number }
  | { kind: 'fail'; iterations: number; maxIterations: number; message: string };

/**
 * The end of a loop that reached its iteration limit unmet: it completes under
 * `on_exhausted: complete`, and otherwise fails.
 */
export function exhaustionVerdict(
  node: LoopNode,
  { startIteration, iterationLimit }: { startIteration: number; iterationLimit: number }
): ExhaustionVerdict {
  // A resume past the cap runs nothing.
  const iterations = Math.max(iterationLimit, startIteration - 1);
  if (node.loop.on_exhausted === 'complete')
    return { kind: 'complete', iterations, exhaustedAt: iterationLimit };
  const message = `Loop node '${node.id}' exceeded max iterations (${String(iterationLimit)}) ${UNMET}. Resuming the run starts no further round; raise 'max_iterations' and start a new run to go on`;
  return { kind: 'fail', iterations, maxIterations: iterationLimit, message };
}

/** A run's {@link exhaustionVerdict}: logged, and a failure is told to the operator. */
export async function exhaustLoop(
  ctx: Pick<RunLayersContext, 'platform' | 'conversationId' | 'workflowRun'>,
  node: LoopNode,
  limits: { startIteration: number; iterationLimit: number }
): Promise<ExhaustionVerdict> {
  const verdict = exhaustionVerdict(node, limits);
  const fields = { nodeId: node.id, maxIterations: limits.iterationLimit };
  if (verdict.kind === 'complete') {
    getLog().info(fields, 'loop.max_iterations_reached_completed');
    return verdict;
  }
  getLog().warn(fields, 'loop.max_iterations_reached');
  await safeSendMessage(ctx.platform, ctx.conversationId, verdict.message, {
    workflowId: ctx.workflowRun.id,
    nodeName: node.id,
  });
  return verdict;
}

/**
 * The operator notice for a completed loop. `exhaustedAt` is the iteration limit when the
 * loop ran out under `on_exhausted: complete`.
 */
export function loopCompletedNotice(node: LoopNode, i: number, exhaustedAt?: number): string {
  return exhaustedAt === undefined
    ? `Loop node '${node.id}' completed after ${String(i)} iteration${i > 1 ? 's' : ''}`
    : `Loop node '${node.id}' reached max iterations (${String(exhaustedAt)}) ${UNMET} and completed with its last output`;
}
