/** Walks a graph plan node by node: the reach checks every node shares, then its kind's simulator. */
import { peerAdmissions } from '../interaction-admission';
import { hasMixedCheckoutGuards } from '../dag/checkout-guard';
import { settledValuesOrThrow } from '../dag/node-source';
import {
  checkComposedBlockBoundaries,
  checkTriggerRule,
  skipReasonForCause,
} from '../dag/trigger-rule';
import { assertIncludeSettings } from '../dag/include-settings';
import { evaluateCondition } from '../condition-evaluator';
import { canSuspend, type DagNode, type GraphPlan, type NodeOutput } from '../schemas';
import {
  bindingShellContext,
  DRY_RUN_ID,
  executesCode,
  firstOperationalFailure,
  recordFailed,
  recordNodeOutcome,
  recordSkipped,
  simulatedNodePath,
  type DryRunContext,
  type OutcomeList,
} from './context';
import { readsGeneratedOutput } from './output-provenance';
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
    assertIncludeSettings(
      node,
      bindingShellContext(ctx, outputs),
      value => !readsGeneratedOutput(value, outputs, ctx.loopBodyScopes, ctx.generatedOutputs)
    );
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

/** A node of a layer with the list its outcomes, and those of its body, are recorded into. */
interface PlacedNode {
  node: DagNode;
  outcomeList: OutcomeList;
}

export async function simulateNodes(
  plan: GraphPlan,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  for (const layer of plan.layers) {
    const parallelCode = ctx.execCode && !hasMixedCheckoutGuards(layer);
    const placed = placeLayer(layer, ctx, parallelCode);
    const phases = ctx.interactionAdmission
      ? [
          placed.filter(({ node }) => !canSuspend(node)),
          placed.filter(({ node }) => canSuspend(node)),
        ]
      : [placed];
    for (const phase of phases) {
      if (shouldStopDryRun(ctx)) return;
      await simulatePhase(phase, outputs, ctx, parallelCode, iteration);
    }
  }
}

/**
 * Gives every node of a layer its place in the listing, in file order, before any of them runs.
 * In a loop group, peers that run in parallel also reserve places for their own entries, so a
 * nested group is listed with its peers, ahead of the steps in their bodies.
 */
function placeLayer(
  layer: readonly DagNode[],
  ctx: DryRunContext,
  parallelCode: boolean
): PlacedNode[] {
  const placed = layer.map((node): PlacedNode => ({ node, outcomeList: [] }));
  const parallel =
    parallelCode && ctx.loopGroupPath.length > 0
      ? phaseSegments(placed.filter(({ node }) => !canSuspend(node))).filter(segment =>
          runsInParallel(segment, ctx)
        )
      : [];
  for (const [index, peer] of placed.entries()) {
    const last = parallel.find(segment => segment[0] === peer)?.at(-1);
    if (last !== undefined) {
      for (const { node } of placed.slice(index, placed.indexOf(last) + 1))
        recordNodeOutcome(node, undefined, ctx);
    }
    ctx.outcomeList.push(peer.outcomeList);
  }
  return placed;
}

async function simulatePhase(
  phase: readonly PlacedNode[],
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  parallelCode: boolean,
  iteration?: number
): Promise<void> {
  if (ctx.interactionAdmission && phase.some(({ node }) => canSuspend(node))) {
    await simulateInteractivePhase(phase, outputs, ctx, ctx.interactionAdmission, iteration);
    return;
  }

  if (!parallelCode) {
    await simulateSequential(phase, outputs, ctx, iteration);
    return;
  }

  for (const segment of phaseSegments(phase)) {
    if (shouldStopDryRun(ctx)) return;
    if (runsInParallel(segment, ctx)) {
      await simulateParallelSegment(segment, outputs, ctx, iteration);
    } else {
      await simulateSequential(segment, outputs, ctx, iteration);
    }
  }
}

function shouldStopDryRun(ctx: DryRunContext): boolean {
  return Boolean(ctx.halted || firstOperationalFailure(ctx.trace));
}

/** Peers run at once only when more than one of them executes code. */
function runsInParallel(segment: readonly PlacedNode[], ctx: DryRunContext): boolean {
  return (
    segment.filter(({ node }) => node.kind === 'loop_group' || executesCode(node, ctx)).length > 1
  );
}

async function simulateInteractivePhase(
  phase: readonly PlacedNode[],
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  interactionAdmission: NonNullable<DryRunContext['interactionAdmission']>,
  iteration?: number
): Promise<void> {
  const peers = peerAdmissions(interactionAdmission, phase.length);
  await Promise.all(
    phase.map(async (peer, index) => {
      const nodeCtx = { ...ctx, interactionAdmission: peers[index].admission };
      try {
        await simulateLayerNode(peer, outputs, nodeCtx, iteration);
        if (nodeCtx.halted) ctx.halted = nodeCtx.halted;
        if (nodeCtx.survivingProbeTree) ctx.survivingProbeTree = true;
      } finally {
        peers[index].finished();
      }
    })
  );
}

async function simulateSequential(
  peers: readonly PlacedNode[],
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  for (const peer of peers) {
    if (shouldStopDryRun(ctx)) return;
    await simulateLayerNode(peer, outputs, ctx, iteration);
  }
}

async function simulateParallelSegment(
  segment: readonly PlacedNode[],
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  const guardedLayerSnapshots = new Set<string>();
  // Each peer runs on its own context copy so loop groups swap scope fields without racing;
  // loop groups omit `guardedLayerSnapshots` so the enclosing layer's snapshot set does not
  // leak into their body. `phaseSegments` already isolates any node that can set `halted`.
  const results = await Promise.allSettled(
    segment.map(async peer => {
      const peerCtx: DryRunContext =
        peer.node.kind === 'loop_group' ? { ...ctx } : { ...ctx, guardedLayerSnapshots };
      try {
        await simulateLayerNode(peer, outputs, peerCtx, iteration);
      } finally {
        if (peerCtx.survivingProbeTree) ctx.survivingProbeTree = true;
      }
    })
  );
  settledValuesOrThrow(results, DRY_RUN_ID);
}

/** A wait, a halt, or a loop group containing one can set `ctx.halted` during a dry run. */
function canStopDryRun(node: DagNode): boolean {
  if (node.kind === 'wait' || node.kind === 'halt') return true;
  return node.kind === 'loop_group' && node.loop_group.nodes.some(canStopDryRun);
}

/** Split a phase only at nodes that can halt the dry-run walk; other peers share a segment. */
function phaseSegments(phase: readonly PlacedNode[]): PlacedNode[][] {
  const segments: PlacedNode[][] = [];
  let current: PlacedNode[] = [];
  for (const peer of phase) {
    if (canStopDryRun(peer.node)) {
      if (current.length) segments.push(current);
      current = [];
      segments.push([peer]);
    } else {
      current.push(peer);
    }
  }
  if (current.length) segments.push(current);
  return segments;
}

async function simulateLayerNode(
  { node, outcomeList }: PlacedNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration?: number
): Promise<void> {
  // Swapped, not copied, for the reason `simulateLoopGroup` gives: `halted` is written back.
  const layerOutcomeList = ctx.outcomeList;
  ctx.outcomeList = outcomeList;
  try {
    await simulateAndRecord(node, outputs, ctx, iteration);
  } finally {
    ctx.outcomeList = layerOutcomeList;
  }
}

async function simulateAndRecord(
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
