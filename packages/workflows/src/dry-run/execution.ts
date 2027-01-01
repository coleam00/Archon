import { observeCheckout } from '../checkout-observation';
import { executionMetadata, newNodeInvocation, startNodeExecution } from '../node-execution';
import { isAgentNode, isExecNode, isLoopNode, type DagNode } from '../schemas';
import type { NodeExecutionMetadata, NodeInvocation } from '../schemas/node-execution';
import { DRY_RUN_ID, executesCode, simulatedNodePath, type DryRunContext } from './context';

/** The record of a node being simulated; a retried step replaces it with its next attempt's. */
export interface SimulatedExecution {
  record: NodeExecutionMetadata | undefined;
}

/**
 * The execution record a real run would give this node, when anything in the simulation
 * reads it: a node another binds with `$<node>.execution.checkoutStart`, or an exec node
 * that actually executes and receives `ARCHON_NODE_EXECUTION`. The checkout it observes
 * is the one executed code runs in. Stubbed nodes change nothing, so their start is the
 * checkout as the simulation reaches them.
 */
export async function simulatedExecution(
  node: DagNode,
  ctx: DryRunContext,
  /** A later attempt's: it keeps the invocation and gets an attempt of its own. */
  invocation?: NodeInvocation
): Promise<NodeExecutionMetadata | undefined> {
  if (!executesCode(node, ctx) && !ctx.checkoutProducers.has(node.id)) return undefined;
  if (!isExecNode(node) && !isAgentNode(node) && !isLoopNode(node)) return undefined;
  const checkoutStart = await observeCheckout(
    ctx.execWorkspace,
    { kind: 'host' },
    { runId: DRY_RUN_ID, artifactsDir: ctx.artifactsDir }
  );
  return executionMetadata(
    startNodeExecution({
      runId: DRY_RUN_ID,
      path: simulatedNodePath(node.id, ctx),
      node,
      invocation: invocation ?? { ...newNodeInvocation(), checkoutStart },
      checkoutStart,
    })
  );
}
