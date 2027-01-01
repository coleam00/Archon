import type { ExecNode } from '../../../schemas';
import type { NodeExecutionResult } from '../../../node-record-serialization';
import type { RunLayersContext } from '../../run-context';
import {
  assertCheckoutUntouched,
  checkoutSnapshotExcludes,
  recordCheckoutViolation,
  snapshotGuardedNode,
  type OnCheckoutViolation,
} from '../../checkout-guard';
import {
  runBudgetedAttempt,
  runDeterministicNodeWithRetry,
  runRetryBoundary,
  type BeforeRetry,
} from '../../retry';
import { executeBashNode } from './bash';
import { executeScriptNode } from './script';

/** What stands around a step's attempts. */
interface ExecSurroundings {
  /** The checkout a `mutates_checkout: false` step is held to. */
  guard: Parameters<typeof snapshotGuardedNode>[0] & Parameters<typeof assertCheckoutUntouched>[0];
  /** Directories the engine itself writes, which never count as a change to the checkout. */
  excludes: readonly string[];
  attempt: () => Promise<NodeExecutionResult>;
  beforeRetry: BeforeRetry;
  violated: OnCheckoutViolation;
}

/**
 * Take a bash or script step to its end, in a run and in a dry run: the checkout guard around
 * the step's `retry:` around its attempts. The guard is outermost, so a violation is never
 * retried. An `attempt` that throws ends the step at once.
 */
export async function settleExecNode(
  node: ExecNode,
  { guard, excludes, attempt, beforeRetry, violated }: ExecSurroundings
): Promise<NodeExecutionResult> {
  const before = await snapshotGuardedNode(guard, node, excludes);
  const result = await runDeterministicNodeWithRetry(node, attempt, beforeRetry);
  return assertCheckoutUntouched(guard, node, excludes, before, result, violated);
}

export async function runExecNode(
  ctx: RunLayersContext,
  node: ExecNode
): Promise<NodeExecutionResult> {
  return settleExecNode(node, {
    guard: ctx,
    excludes: checkoutSnapshotExcludes(ctx),
    attempt: () =>
      runBudgetedAttempt(ctx, node, async reserve => {
        if (node.runtime === 'sh') {
          await reserve();
          return executeBashNode(ctx, node);
        }
        return executeScriptNode(ctx, node, reserve);
      }),
    beforeRetry: runRetryBoundary({
      node,
      platform: ctx.platform,
      conversationId: ctx.conversationId,
      workflowRun: ctx.workflowRun,
      store: ctx.deps.store,
      stepName: ctx.stepNamePrefix + node.id,
      iteration: ctx.loopGroupPath.at(-1)?.iteration,
    }),
    violated: (violation, result) => recordCheckoutViolation(ctx, node, violation, result),
  });
}
