/** Walks a graph plan node by node: the reach checks every node shares, then its kind's simulator. */
import { peerAdmissions } from '../interaction-admission';
import { hasMixedCheckoutGuards } from '../dag/checkout-guard';
import { settledValuesOrThrow } from '../dag/node-source';
import {
  checkComposedBlockBoundaries,
  checkTriggerRule,
  skipReasonForCause,
} from '../dag/trigger-rule';
import { evaluateCondition } from '../condition-evaluator';
import { canSuspend, type DagNode, type GraphPlan, type NodeOutput } from '../schemas';
import type { NodeOutcome } from '../schemas/node-outcomes';
import {
  DRY_RUN_ID,
  executesCode,
  firstOperationalFailure,
  recordFailed,
  recordNodeOutcome,
  recordSkipped,
  simulatedNodePath,
  type DryRunContext,
} from './context';
import { simulatedExecution, type SimulatedExecution } from './execution';
import { simulateAgentOrExec } from './nodes/agent-exec';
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
      // `ctx.inputs` mirrors the executor's `RunDerived.inputs` (#2610): a `when:`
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
  iteration: number | undefined,
  execution: SimulatedExecution
): Promise<void> | void {
  switch (node.kind) {
    case 'loop':
      return simulateLoop(node, outputs, ctx, iteration);
    case 'loop_group':
      return simulateLoopGroup(node, outputs, ctx, iteration);
    case 'wait':
      return simulateWait(node, outputs, ctx, iteration);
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
  iteration: number | undefined,
  execution: SimulatedExecution
): Promise<void> {
  if (!isReached(node, outputs, ctx, iteration)) return;
  if (node.kind === 'wait') {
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
  const invocationId = randomUUID();
  try {
    const packDir = await nodePackDir(ctx.sourceRoots, ctx.workflow.pack, node);
    await runWithNodeScratch(getNodeScratchDir(ctx.artifactsDir, invocationId), () =>
      runWithPackDir(packDir, async () =>
        simulateNodeKind(node, outputs, ctx, iteration, execution)
      )
    );
  } catch (error) {
    recordFailed(
      node,
      outputs,
      ctx,
      (error as Error).message,
      undefined,
      iteration,
      error instanceof DryRunProbeOperationalError ? { kind: 'operational' } : {}
    );
  } finally {
    // Record the result before cleanup, but release the branch before a dependent starts.
    if (!ctx.survivingProbeTree)
      await releaseNodeScratch({
        artifactsDir: ctx.artifactsDir,
        invocationId,
        repoPath: ctx.execWorkspace,
        execContext: { kind: 'host' },
        logContext: { workflowRunId: DRY_RUN_ID, nodeId: node.id, invocationId },
      });
  }
}

export async function simulateNodes(
  plan: GraphPlan,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  for (const layer of plan.layers) {
    const parallelCode = ctx.execCode && !hasMixedCheckoutGuards(layer);
    const phases = ctx.interactionAdmission
      ? [layer.filter(node => !canSuspend(node)), layer.filter(canSuspend)]
      : [layer];
    for (const phase of phases) {
      if (ctx.halted || firstOperationalFailure(ctx.trace)) return;
      await simulatePhase(phase, outputs, ctx, parallelCode, iteration);
    }
  }
}

async function simulatePhase(
  phase: readonly DagNode[],
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  parallelCode: boolean,
  iteration?: number
): Promise<void> {
  if (ctx.interactionAdmission && phase.some(canSuspend)) {
    await simulateInteractivePhase(phase, outputs, ctx, ctx.interactionAdmission, iteration);
    return;
  }

  if (!parallelCode) {
    await simulateSequential(phase, outputs, ctx, iteration);
    return;
  }

  for (const segment of phaseSegments(phase)) {
    if (shouldStopDryRun(ctx)) return;
    if (segment.filter(node => runsConcurrentCode(node, ctx)).length <= 1) {
      await simulateSequential(segment, outputs, ctx, iteration);
    } else {
      await simulateParallelSegment(segment, outputs, ctx, iteration);
    }
  }
}

function shouldStopDryRun(ctx: DryRunContext): boolean {
  return Boolean(ctx.halted || firstOperationalFailure(ctx.trace));
}

function runsConcurrentCode(node: DagNode, ctx: DryRunContext): boolean {
  return node.kind === 'loop_group' || executesCode(node, ctx);
}

async function simulateInteractivePhase(
  phase: readonly DagNode[],
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  interactionAdmission: NonNullable<DryRunContext['interactionAdmission']>,
  iteration?: number
): Promise<void> {
  const peers = peerAdmissions(interactionAdmission, phase.length);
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
}

async function simulateSequential(
  nodes: readonly DagNode[],
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  for (const node of nodes) {
    if (shouldStopDryRun(ctx)) return;
    await simulateLayerNode(node, outputs, ctx, iteration);
  }
}

async function simulateParallelSegment(
  segment: readonly DagNode[],
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  if (ctx.loopGroupPath.length > 0) {
    for (const node of segment) recordNodeOutcome(node, undefined, ctx);
  }
  const existingKeys = new Set(ctx.nodeOutcomes.byInvocation.keys());
  const guardedLayerSnapshots = new Set<string>();
  // Each peer runs on its own context copy so loop groups swap scope fields without racing;
  // loop groups omit `guardedLayerSnapshots` so the enclosing layer's snapshot set does not
  // leak into their body. `phaseSegments` already isolates any node that can set `halted`.
  const results = await Promise.allSettled(
    segment.map(async node => {
      const peerCtx: DryRunContext =
        node.kind === 'loop_group' ? { ...ctx } : { ...ctx, guardedLayerSnapshots };
      try {
        await simulateLayerNode(node, outputs, peerCtx, iteration);
      } finally {
        if (peerCtx.survivingProbeTree) ctx.survivingProbeTree = true;
      }
    })
  );
  settledValuesOrThrow(results, DRY_RUN_ID);
  orderParallelOutcomes(
    ctx.nodeOutcomes.byInvocation,
    existingKeys,
    segment,
    ctx.loopGroupPath.length
  );
}

/** Keeps entries added by concurrent peers (such as loop-group bodies) in segment file order. */
function orderParallelOutcomes(
  byInvocation: Map<string, NodeOutcome | undefined>,
  existingKeys: ReadonlySet<string>,
  segment: readonly DagNode[],
  depth: number
): void {
  const added: [string, NodeOutcome | undefined][] = [];
  for (const entry of byInvocation) {
    if (!existingKeys.has(entry[0])) added.push(entry);
  }
  if (added.length <= 1) return;
  const rank = new Map(segment.map((node, index) => [node.id, index]));
  const ownerRank = (outcome: NodeOutcome | undefined): number => {
    const id = outcome?.loop_group_path?.[depth]?.groupId ?? outcome?.node_id.split('.')[depth];
    return (id !== undefined ? rank.get(id) : undefined) ?? segment.length;
  };
  added.sort(([, a], [, b]) => ownerRank(a) - ownerRank(b));
  for (const [key] of added) byInvocation.delete(key);
  for (const [key, value] of added) byInvocation.set(key, value);
}

/** A wait, a halt, or a loop group containing one can set `ctx.halted` during a dry run. */
function canStopDryRun(node: DagNode): boolean {
  if (node.kind === 'wait' || node.kind === 'halt') return true;
  return node.kind === 'loop_group' && node.loop_group.nodes.some(canStopDryRun);
}

/** Split a phase only at nodes that can halt the dry-run walk; other peers share a segment. */
function phaseSegments(phase: readonly DagNode[]): DagNode[][] {
  const segments: DagNode[][] = [];
  let current: DagNode[] = [];
  for (const node of phase) {
    if (canStopDryRun(node)) {
      if (current.length) segments.push(current);
      current = [];
      segments.push([node]);
    } else {
      current.push(node);
    }
  }
  if (current.length) segments.push(current);
  return segments;
}

async function simulateLayerNode(
  node: DagNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  const execution: SimulatedExecution = { record: await simulatedExecution(node, ctx) };
  await simulateNode(node, outputs, ctx, iteration, execution);
  let result = outputs.get(node.id);
  try {
    await publishTypedOutput(node, result, ctx);
  } catch (error) {
    recordFailed(node, outputs, ctx, (error as Error).message, undefined, iteration);
    result = outputs.get(node.id);
  }
  if (ctx.execCode && result !== undefined && result.state !== 'failed') {
    if (ctx.generatedOutputs.has(result)) ctx.unlistedNodes.add(simulatedNodePath(node.id, ctx));
    else recordNodeOutcome(node, result, ctx);
  }
  if (result?.state === 'failed') ctx.interactionAdmission?.failed(node.id);
  if (execution.record !== undefined && result !== undefined && result.state !== 'skipped') {
    const observed = { ...result, execution: execution.record };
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
    await writeNodeArtifact(ctx.artifactsDir, { ...artifact, runId: DRY_RUN_ID }, text);
  }
  ctx.typedOutputs.push({ recorded, output: result });
}
