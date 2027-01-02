import { safeSendMessage } from '../../../platform-messages';
import type { LoopGroupNode } from '../../../schemas';
import type { WorkflowRunStatus } from '../../../schemas/run-status';
import { getLog } from '../../log';
import type { RunLayersContext } from '../../run-context';
import { readRunStatusAtBoundary, shouldContinueStreamingForStatus } from '../../run-control';

const UNMET = "without a passing 'until_bash' check";

function msgContext(
  ctx: Pick<RunLayersContext, 'workflowRun'>,
  node: LoopGroupNode
): { workflowId: string; nodeName: string } {
  return { workflowId: ctx.workflowRun.id, nodeName: node.id };
}

/** How a loop that ran out of iterations unmet ends; the caller records it. */
export type ExhaustionVerdict =
  | { kind: 'complete'; iterations: number; exhaustedAt: number }
  | { kind: 'fail'; iterations: number; maxIterations: number; message: string };

/**
 * The end of a loop that reached its iteration limit unmet: it completes under
 * `on_exhausted: complete`, and otherwise fails.
 */
export function exhaustionVerdict(
  node: LoopGroupNode,
  { startIteration, iterationLimit }: { startIteration: number; iterationLimit: number }
): ExhaustionVerdict {
  // A resume past the cap runs nothing.
  const iterations = Math.max(iterationLimit, startIteration - 1);
  if (node.loop_group.on_exhausted === 'complete')
    return { kind: 'complete', iterations, exhaustedAt: iterationLimit };
  const message = `Loop node '${node.id}' exceeded max iterations (${String(iterationLimit)}) ${UNMET}. Resuming the run starts no further round; raise 'max_iterations' and start a new run to go on`;
  return { kind: 'fail', iterations, maxIterations: iterationLimit, message };
}

/** A run's {@link exhaustionVerdict}: logged, and a failure is told to the operator. */
export async function exhaustLoop(
  ctx: Pick<RunLayersContext, 'platform' | 'conversationId' | 'workflowRun'>,
  node: LoopGroupNode,
  limits: { startIteration: number; iterationLimit: number }
): Promise<ExhaustionVerdict> {
  const verdict = exhaustionVerdict(node, limits);
  const fields = { nodeId: node.id, maxIterations: limits.iterationLimit };
  if (verdict.kind === 'complete') {
    getLog().info(fields, 'loop_group_node.max_iterations_reached_completed');
    return verdict;
  }
  getLog().warn(fields, 'loop_group_node.max_iterations_reached');
  await safeSendMessage(ctx.platform, ctx.conversationId, verdict.message, msgContext(ctx, node));
  return verdict;
}

/**
 * The operator notice for a completed loop. `exhaustedAt` is the iteration limit when the
 * loop ran out under `on_exhausted: complete`.
 */
export function loopCompletedNotice(node: LoopGroupNode, i: number, exhaustedAt?: number): string {
  return exhaustedAt === undefined
    ? `Loop node '${node.id}' completed after ${String(i)} iteration${i > 1 ? 's' : ''}`
    : `Loop node '${node.id}' reached max iterations (${String(exhaustedAt)}) ${UNMET} and completed with its last output`;
}

/**
 * The run status that stops a loop before iteration `i`, after telling the operator;
 * undefined when the loop goes on. `paused` is tolerated for the same reason as the
 * streaming check: a sibling wait node in the same topological layer may pause the
 * run while this loop is between iterations, and the loop continues its own iterations
 * regardless of unrelated pauses elsewhere in the DAG. A missing run row reads as
 * `deleted`.
 */
export async function stopStatusBetweenIterations(
  ctx: Pick<RunLayersContext, 'deps' | 'platform' | 'conversationId' | 'workflowRun'>,
  node: LoopGroupNode,
  i: number
): Promise<WorkflowRunStatus | 'deleted' | undefined> {
  const runStatus = await readRunStatusAtBoundary(ctx.deps.store, ctx.workflowRun.id, node.id);
  if (shouldContinueStreamingForStatus(runStatus)) return undefined;
  const effectiveStatus = runStatus ?? 'deleted';
  getLog().info(
    { workflowRunId: ctx.workflowRun.id, nodeId: node.id, iteration: i, status: effectiveStatus },
    'loop_group_node.stop_detected'
  );
  await safeSendMessage(
    ctx.platform,
    ctx.conversationId,
    `Loop node '${node.id}' stopped at iteration ${String(i)} (${effectiveStatus})`,
    msgContext(ctx, node)
  );
  return effectiveStatus;
}
