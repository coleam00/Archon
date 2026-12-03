/** Walks a graph plan node by node: the reach checks every node shares, then its kind's simulator. */
import { peerAdmissions } from '../interaction-admission';
import {
  checkComposedBlockBoundaries,
  checkTriggerRule,
  skipReasonForCause,
} from '../dag/trigger-rule';
import { evaluateCondition } from '../condition-evaluator';
import { observeCheckout } from '../checkout-observation';
import { executionMetadata, newNodeInvocation, startNodeExecution } from '../node-execution';
import type { NodeExecutionMetadata } from '../schemas/node-execution';
import {
  canSuspend,
  isAgentNode,
  isExecNode,
  isLoopNode,
  type DagNode,
  type GraphPlan,
  type NodeOutput,
} from '../schemas';
import {
  firstOperationalFailure,
  hasAuthoredStub,
  recordFailed,
  recordSkipped,
  type DryRunContext,
} from './context';
import { simulateAgentOrExec } from './nodes/agent-exec';
import { simulateGate } from './nodes/gate';
import { simulateHalt } from './nodes/halt';
import { simulateLoop } from './nodes/loop';
import { simulateLoopGroup } from './nodes/loop-group';
import { simulateWait } from './nodes/wait';
import { simulateChildRunNode } from './nodes/workflow';
import { nodePackDir } from '../pack-dir';
import { runWithNodeScratch, runWithPackDir } from '../workflow-variables';
import { getNodeScratchDir } from '@archon/paths/archon-paths';
import { randomUUID } from 'node:crypto';
import { releaseNodeScratch } from '../run-scratch';
import { writeNodeArtifact } from '../artifacts-index';
import { DryRunProbeOperationalError } from './until-bash';

/** Whether the node runs at all; a node the trigger rule or its `when:` turns away is recorded here. */
function isReached(
  node: DagNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): boolean {
  try {
    const boundaryDecision = checkComposedBlockBoundaries(node, outputs, ctx.inputs, {
      loopBodyScopes: ctx.loopBodyScopes,
    });
    if (boundaryDecision.decision === 'skip') {
      recordSkipped(
        node,
        outputs,
        ctx,
        skipReasonForCause(boundaryDecision.cause),
        boundaryDecision.cause,
        iteration,
        boundaryDecision.error instanceof Error ? boundaryDecision.error.message : undefined
      );
      return false;
    }
    const triggerDecision = checkTriggerRule(node, outputs);
    if (triggerDecision.decision === 'skip') {
      recordSkipped(node, outputs, ctx, 'trigger_rule', triggerDecision.cause, iteration);
      return false;
    }
    if (node.when) {
      // `ctx.inputs` mirrors the executor's `resolveRunInputs` (#2610): a `when:`
      // referencing `$INPUTS.<name>` branches on the same effective map a real run reads.
      const condition = evaluateCondition(node.when, outputs, ctx.inputs, {
        loopPrevOutputs: ctx.loopPrevOutputs,
      });
      if (!condition.parsed) {
        recordSkipped(
          node,
          outputs,
          ctx,
          'when_condition_parse_error',
          { kind: 'condition_parse_error', expr: node.when },
          iteration
        );
        return false;
      }
      if (!condition.result) {
        recordSkipped(
          node,
          outputs,
          ctx,
          'when_condition',
          { kind: 'condition', expr: node.when },
          iteration
        );
        return false;
      }
    }
  } catch (error) {
    recordFailed(node, outputs, ctx, (error as Error).message, undefined, iteration);
    return false;
  }
  return true;
}

function simulateNodeKind(
  node: DagNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number,
  execution?: NodeExecutionMetadata
): Promise<void> | void {
  switch (node.kind) {
    case 'loop':
      return simulateLoop(node, outputs, ctx, iteration);
    case 'loop_group':
      return simulateLoopGroup(node, outputs, ctx, iteration);
    case 'wait':
      return simulateWait(node, outputs, ctx, iteration);
    case 'gate':
      return simulateGate(node, outputs, ctx, iteration);
    case 'halt':
      return simulateHalt(node, outputs, ctx, iteration);
    case 'workflow':
    case 'compose_fan_out':
      return simulateChildRunNode(node, outputs, ctx, iteration);
    case 'agent':
    case 'exec':
      return simulateAgentOrExec(node, outputs, ctx, iteration, execution);
  }
}

async function simulateNode(
  node: DagNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number,
  execution?: NodeExecutionMetadata
): Promise<void> {
  if (!isReached(node, outputs, ctx, iteration)) return;
  if (node.kind === 'gate' || node.kind === 'wait') {
    await ctx.interactionAdmission?.beforeInteraction();
  }
  const origin = ctx.interactionAdmission?.failure();
  if (origin !== undefined && node.kind !== 'loop_group' && canSuspend(node)) {
    recordSkipped(
      node,
      outputs,
      ctx,
      'loop body failed',
      { kind: 'upstream_failed', origin },
      iteration
    );
    return;
  }
  try {
    const packDir = await nodePackDir(ctx.sourceRoots, ctx.workflow.pack, node);
    // Released when the simulated node ends, as in a live run, so a dependent that adds a
    // worktree on the same branch behaves as it would live.
    const invocationId = randomUUID();
    try {
      await runWithNodeScratch(getNodeScratchDir(ctx.artifactsDir, invocationId), () =>
        runWithPackDir(packDir, async () =>
          simulateNodeKind(node, outputs, ctx, iteration, execution)
        )
      );
    } finally {
      if (!ctx.survivingProbeTree)
        await releaseNodeScratch({
          artifactsDir: ctx.artifactsDir,
          invocationId,
          repoPath: ctx.execWorkspace,
          execContext: { kind: 'host' },
          logContext: { workflowRunId: 'dry-run', nodeId: node.id, invocationId },
        });
    }
  } catch (error) {
    recordFailed(
      node,
      outputs,
      ctx,
      (error as Error).message,
      undefined,
      iteration,
      error instanceof DryRunProbeOperationalError ? 'operational' : undefined
    );
  }
}

export async function simulateNodes(
  plan: GraphPlan,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  for (const layer of plan.layers) {
    const phases = ctx.interactionAdmission
      ? [layer.filter(node => !canSuspend(node)), layer.filter(canSuspend)]
      : [layer];
    for (const phase of phases) {
      if (ctx.halted || ctx.survivingProbeTree || firstOperationalFailure(ctx.trace)) return;
      await simulatePhase(phase, outputs, ctx, iteration);
    }
  }
}

async function simulatePhase(
  phase: readonly DagNode[],
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  if (ctx.interactionAdmission && phase.some(canSuspend)) {
    const peers = peerAdmissions(ctx.interactionAdmission, phase.length);
    await Promise.all(
      phase.map(async (node, index) => {
        const nodeCtx = { ...ctx, interactionAdmission: peers[index].admission };
        try {
          await simulateLayerNode(node, outputs, nodeCtx, iteration);
          if (nodeCtx.halted) ctx.halted = nodeCtx.halted;
          if (nodeCtx.survivingProbeTree) ctx.survivingProbeTree = true;
        } finally {
          peers[index].finished();
        }
      })
    );
  } else {
    for (const node of phase) {
      if (ctx.halted || ctx.survivingProbeTree || firstOperationalFailure(ctx.trace)) return;
      await simulateLayerNode(node, outputs, ctx, iteration);
    }
  }
}

async function simulateLayerNode(
  node: DagNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  const execution = await simulatedExecution(node, ctx);
  await simulateNode(node, outputs, ctx, iteration, execution);
  let result = outputs.get(node.id);
  try {
    await publishTypedOutput(node, result, ctx);
  } catch (error) {
    recordFailed(node, outputs, ctx, (error as Error).message, undefined, iteration);
    result = outputs.get(node.id);
  }
  if (ctx.execCode && result !== undefined && !ctx.generatedOutputs.has(result))
    recordNodeOutcome(node, result, ctx);
  if (result?.state === 'failed') ctx.interactionAdmission?.failed(node.id);
  if (execution !== undefined && result !== undefined && result.state !== 'skipped') {
    const observed = { ...result, execution };
    if (ctx.generatedOutputs.has(result)) ctx.generatedOutputs.add(observed);
    outputs.set(node.id, observed);
  }
}

async function publishTypedOutput(
  node: DagNode,
  result: NodeOutput | undefined,
  ctx: DryRunContext
): Promise<void> {
  if (result?.state !== 'completed' || !node.output_type) return;
  const recorded = {
    nodeId: node.id,
    outputType: node.output_type,
    ...(ctx.loopGroupPath.length > 0 ? { loopGroupPath: [...ctx.loopGroupPath] } : {}),
    producedAt: new Date().toISOString(),
    source: `the simulated output of node '${node.id}'`,
    text: result.output,
  };
  if (ctx.execCode && !ctx.generatedOutputs.has(result)) {
    const { source: _source, text, ...artifact } = recorded;
    await writeNodeArtifact(ctx.artifactsDir, { ...artifact, runId: 'dry-run' }, text);
  }
  ctx.typedOutputs.push({ recorded, output: result });
}

function recordNodeOutcome(node: DagNode, result: NodeOutput, ctx: DryRunContext): void {
  ctx.nodeOutcomes.push({
    node_id: [...ctx.loopGroupPath.map(frame => frame.groupId), node.id].join('.'),
    state: result.state,
    ...(ctx.loopGroupPath.length > 0 ? { loop_group_path: [...ctx.loopGroupPath] } : {}),
    ...(result.state === 'failed' ? { error: result.error } : {}),
    ...(result.state === 'skipped' ? { cause: result.cause } : {}),
    ...(result.state === 'completed' &&
    node.output_format !== undefined &&
    'structuredOutput' in result
      ? { output: result.structuredOutput }
      : {}),
  });
}

/**
 * The execution record a real run would give this node, when anything in the simulation
 * reads it: a node another binds with `$<node>.execution.checkoutStart`, or an exec node
 * that actually executes and receives `ARCHON_NODE_EXECUTION`. The checkout it observes
 * is the one executed code runs in. Stubbed nodes change nothing, so their start is the
 * checkout as the simulation reaches them.
 */
async function simulatedExecution(
  node: DagNode,
  ctx: DryRunContext
): Promise<NodeExecutionMetadata | undefined> {
  const executes = isExecNode(node) && ctx.execCode && !hasAuthoredStub(node, ctx);
  if (!executes && !ctx.checkoutProducers.has(node.id)) return undefined;
  if (!isExecNode(node) && !isAgentNode(node) && !isLoopNode(node)) return undefined;
  const checkoutStart = await observeCheckout(
    ctx.execWorkspace,
    { kind: 'host' },
    { runId: 'dry-run', artifactsDir: ctx.artifactsDir }
  );
  return executionMetadata(
    startNodeExecution({
      runId: 'dry-run',
      path: node.id,
      node,
      invocation: { ...newNodeInvocation(), checkoutStart },
      checkoutStart,
    })
  );
}
