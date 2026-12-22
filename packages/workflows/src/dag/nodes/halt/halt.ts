import type { HaltNode, NodeOutput } from '../../../schemas';
import { serializeNodeOutput, serializeNodeStateRecord } from '../../../node-record-serialization';
import { finishNodeExecution } from '../../../node-execution';
import type { NodeExecutionRecord } from '../../../schemas/node-execution';
import { recordDerivedNodeState, recordNodeState } from '../../../node-event-write';
import { getWorkflowEventEmitter } from '../../../event-emitter';
import { requireTerminalStatusWrite } from '../../../terminal-status-write';
import { safeSendMessage } from '../../../platform-messages';
import { beginExecution, type RunLayersContext } from '../../run-context';
import { substituteNodeOutputRefs } from '../../references';

/**
 * A `cancel:` node ends its run. Nodes beside it may still be running, so it decides the end
 * (`RunEnding`), and its own completion commits with the cancel once they have stopped.
 */
export async function executeHaltNode(ctx: RunLayersContext, node: HaltNode): Promise<NodeOutput> {
  const execution = beginExecution(ctx, node);
  await recordNodeState({ store: ctx.deps.store, logDir: ctx.logDir }, execution);
  const reason = substituteNodeOutputRefs(node.reason, ctx.nodeOutputs, ctx.loopBodyScopes);
  const cancelMsg = `❌ **Workflow cancelled** (node \`${node.id}\`): ${reason}`;
  await safeSendMessage(ctx.platform, ctx.conversationId, cancelMsg, {
    workflowId: ctx.workflowRun.id,
    nodeName: node.id,
  });
  ctx.ending.decide('cancelled', () => recordHalt(ctx, node, execution, reason));
  return serializeNodeOutput(execution);
}

async function recordHalt(
  ctx: RunLayersContext,
  node: HaltNode,
  execution: NodeExecutionRecord,
  reason: string
): Promise<void> {
  const completion = finishNodeExecution(execution, { status: 'completed' });
  const { nodeEvent } = await requireTerminalStatusWrite(
    ctx.deps.store.cancelWorkflowRun(
      ctx.workflowRun.id,
      {
        step_name: ctx.stepNamePrefix + node.id,
        reason,
        cancel_reason: 'halt_node',
      },
      { nodeEvent: serializeNodeStateRecord(completion) }
    ),
    { workflowRunId: ctx.workflowRun.id, site: 'dag.halt_cancel' }
  );
  // The store commits the node's completion only when the cancel records `cancelled_by_node`, so
  // a cancel on a run another writer cancelled or failed first leaves the node started.
  if (nodeEvent) await recordDerivedNodeState({ logDir: ctx.logDir }, node, nodeEvent);
  getWorkflowEventEmitter().emit({
    type: 'workflow_cancelled',
    runId: ctx.workflowRun.id,
    nodeId: node.id,
    reason,
  });
}
