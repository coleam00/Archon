/**
 * The layer walker: runs a DAG's (or subgraph's) topological layers, deciding per node
 * whether it is replayed from a prior pass, skipped, or dispatched, and folding each
 * layer's results into the shared run context.
 */
import { observeReturnsCheckout } from '../run-result';
import { isWorkflowExecutionInterruption } from '../execution-interruption';
import { peerAdmissions } from '../interaction-admission';
import { findFanOutChildRuns } from './nodes/workflow/fan-out-children';
import { finishNodeExecution, describeExecutionNode } from '../node-execution';
import { NodeEventWriteError, recordNodeState, recordedNodeError } from '../node-event-write';
import type { DagNode, SessionCursor, SkipCause } from '../schemas';
import {
  canSuspend,
  isLoopNode,
  nodeUsesPersistedScope,
  readSubrunMetadata,
  isNodeContextResume,
  startsSequentialSession,
} from '../schemas';
import { checksSettings } from '../schemas/given-inputs';
import type { PersistedNodeOutput } from '../store';
import type { NodeExecutionResult } from '../node-record-serialization';
import { RunBudgetRefusedError } from '../run-budget';
import { TerminalStatusWriteError } from '../terminal-status-write';
import { evaluateCondition } from '../condition-evaluator';
import { writeNodeArtifact } from '../artifacts-index';
import { safeSendMessage } from '../platform-messages';
import { reportedCostUsd } from '@archon/provider-contract';
import { getLog } from './log';
import { sumTokenUsage } from './usage';
import { RunSourceUnreadableError, settleSequentially, settledValuesOrThrow } from './node-source';
import { reachedUnknownOutcome } from './unknown-outcome';
import {
  beginExecution,
  type LayerNodeResult,
  type RunLayersContext,
  walkInvocation,
} from './run-context';
import { readRunStatusAtBoundary, runAcceptsWork } from './run-control';
import { clearLoopExports, deleteSessionsOf, ownsBodySessionCursor } from './resume-lineage';
import { formatPersistedNodeOutput, persistedExecutionOutput } from './node-output';
import { LayerCopies, runInCheckoutCopy } from './checkout-copy';
import { hasMixedCheckoutGuards, isCheckoutGuarded, runsInCopies } from './checkout-guard';
import { checkComposedBlockBoundaries, checkTriggerRule } from './trigger-rule';
import { assertIncludeSettings } from './include-settings';
import { skipNode } from './skip-node';
import { dispatchNode } from './dispatch';
import { nodePackDir } from '../pack-dir';
import { runWithPackDir } from '../workflow-variables';
import { releaseAdmittedScratch, releaseInvocationScratch, runInNodeScratch } from './node-scratch';
import { priorSuccessFate, replayedFailureOutput } from './replay-plan';
/**
 * Walk the topological `layers` of a DAG (or subgraph), executing each layer's nodes
 * concurrently within each admission phase, aggregating results into `ctx.nodeOutputs` and usage into
 * `ctx`. Stops early on a non-running run state (paused/cancelled/deleted) or once a
 * node failed over an unknown outcome — the caller always proceeds to its own terminal tally.
 * The top-level walk also stops at `ctx.operatorPause`: before each layer dispatches, before
 * the next node of a layer it runs one node at a time, or once a loop or list in the layer
 * stopped there.
 *
 * Returns whether the walk reached the end of the graph with no node left running. Only the
 * walk knows: on a resume `ctx.nodeOutputs` starts with the prior pass's results, so a full
 * map does not show that this pass got to every node.
 *
 * Shared by the top-level DAG, `executeLoopNode`'s per-iteration body and each
 * composed fan-out instance; `ctx.stepNamePrefix` is empty for the top-level DAG.
 */
export async function runLayers(ctx: RunLayersContext): Promise<boolean> {
  // nodeOutputs + accumulators + lastSequentialSession are mutated in place on `ctx`.

  for (let layerIdx = 0; layerIdx < ctx.layers.length; layerIdx++) {
    if (ctx.containerPause?.publish && ctx.claimedWorkPausePolicy !== 'finish_through_parent_pause')
      return false;
    await ctx.toolAttention.refresh();
    if (await ctx.operatorPause?.stopsHere()) return false;
    const layer = ctx.layers[layerIdx];
    const stopped = await runLayer(ctx, layer, layerIdx);

    if (stopped || ctx.operatorPause?.reached) return false;
    // Also asked after the last layer, for its notice: a stop there leaves nothing undone.
    const stops = await stopsBetweenLayers(ctx, layerIdx);
    if (stops && layerIdx < ctx.layers.length - 1) return false;
  }
  return !ctx.layers.flat().some(node => ctx.nodeOutputs.get(node.id)?.state === 'running');
}

async function runLayer(
  ctx: RunLayersContext,
  layer: readonly DagNode[],
  layerIdx: number
): Promise<boolean> {
  const isParallelLayer = layer.length > 1;

  if (isParallelLayer) {
    ctx.lastSequentialSession = undefined; // reset — parallel nodes can't share sessions
  }

  // Build a thunk per node so the layer can run either concurrently or strictly
  // sequentially within an admission phase. The `mutates_checkout: false` assertion snapshots before and
  // asserts after a node's own execution, so when a guarded node shares the layer
  // with any node that isn't checkout-guarded (including loop/workflow
  // siblings whose internal execution would overlap the window), that sibling's
  // legitimate write would fail the guarded node: such a mixed layer runs
  // sequentially. A layer of guarded nodes only runs concurrently, each node in its own
  // copy of the checkout, where only the writer sees its write. In the checkout itself,
  // which a node without a copy works in, a write fails every guarded node whose window
  // it landed in, each error naming the siblings.
  const serializeLayer = hasMixedCheckoutGuards(layer);
  const guardedLayerSnapshots = serializeLayer ? undefined : new Set<string>();
  const copies = runsInCopies(layer, ctx.execContext) ? new LayerCopies(ctx, layer) : undefined;
  // A nested interaction can persist a pause before its ordinary sibling settles.
  // Settle ordinary peers first inside loop bodies so admission sees their failures.
  const phases = ctx.interactionAdmission
    ? [layer.filter(node => !canSuspend(node)), layer.filter(canSuspend)]
    : [layer];
  for (const phase of phases) {
    if (ctx.containerPause?.publish && ctx.claimedWorkPausePolicy !== 'finish_through_parent_pause')
      break;
    if (ctx.operatorPause?.reached) break;
    const { failed, stopped } = await runLayerPhase(
      ctx,
      phase,
      isParallelLayer,
      serializeLayer,
      guardedLayerSnapshots,
      copies
    );

    if (failed) getLog().warn({ layerIdx, nodeCount: layer.length }, 'dag_layer_had_failures');
    if (stopped) return true;
  }
  return false;
}

async function runLayerPhase(
  ctx: RunLayersContext,
  layer: readonly DagNode[],
  isParallelLayer: boolean,
  serializeLayer: boolean,
  guardedLayerSnapshots: Set<string> | undefined,
  copies: LayerCopies | undefined
): Promise<{ failed: boolean; stopped: boolean }> {
  const peers =
    ctx.interactionAdmission && layer.some(canSuspend)
      ? peerAdmissions(ctx.interactionAdmission, layer.length)
      : undefined;
  // Mixed checkout guards still require sequential execution within each phase.
  const sequential = serializeLayer && layer.some(isCheckoutGuarded);
  // The nodes that were dispatched or whose admission has not settled: a skipped one leaves.
  const mayRun = new Set(sequential ? [] : layer.map(node => node.id));
  const besideOthers = (id: string): boolean => [...mayRun].some(other => other !== id);
  let stopped = false; // a node failed over an unknown outcome: nothing queued starts
  const nodeThunks = layer.map(
    (node, index): (() => Promise<LayerNodeResult>) =>
      async (): Promise<LayerNodeResult> => {
        const invocation = walkInvocation(ctx, node.id);
        const nodeCtx: RunLayersContext = {
          ...ctx,
          currentExecution: undefined,
          interactionAdmission: peers?.[index].admission ?? ctx.interactionAdmission,
          guardedLayerSnapshots,
          // A body's node also runs beside whatever its loop runs beside.
          besideOthers: () => ctx.besideOthers?.() === true || besideOthers(node.id),
          nodeInvocation: invocation,
        };
        let settled: LayerNodeResult;
        try {
          const admission = () => admitNode(nodeCtx, node);
          const admitted = await (copies?.admit(node, admission) ?? admission());
          if (admitted !== undefined) mayRun.delete(node.id);
          if (admitted !== undefined) {
            await releaseAdmittedScratch(
              nodeCtx,
              node,
              invocation.id,
              admitted,
              ctx.priorCompletedNodes
            );
          }
          const result =
            admitted ??
            (await runInNodeScratch(nodeCtx, node, invocation.id, async () => {
              const dispatch = (at: RunLayersContext) => dispatchNode(at, node, isParallelLayer);
              return runWithPackDir(
                await nodePackDir(nodeCtx.workflowSourceRoots, nodeCtx.workflowPack, node),
                () =>
                  copies ? runInCheckoutCopy(nodeCtx, node, copies, dispatch) : dispatch(nodeCtx)
              );
            }));
          if (admitted === undefined)
            await observeReturnsCheckout(nodeCtx, node.id, result.output, besideOthers(node.id));
          if (result.output.state === 'failed') nodeCtx.interactionAdmission?.failed(node.id);
          settled = result;
        } catch (error) {
          if (isWorkflowExecutionInterruption(error)) throw error;
          nodeCtx.interactionAdmission?.failed(node.id);
          // A failed admission settles an invocation a prior pass may have left scratch for.
          await releaseInvocationScratch(nodeCtx, node, invocation.id);
          settled = await recordPreExecutionFailure(nodeCtx, node, error);
        } finally {
          peers?.[index].finished();
        }
        // A nested loop that skips or fails in this round must not leave an earlier
        // round's exported session visible to later resumers in the same outer iteration.
        if (
          isLoopNode(node) &&
          (settled.output.state === 'skipped' || settled.output.state === 'failed')
        ) {
          clearLoopExports(node, nodeCtx.nodeSessionHandles, nodeCtx.bodySessionCursors);
        }
        // Outside the handler: never over the node's record. Only true assigns: no peer clears it.
        if (await reachedUnknownOutcome(ctx, node, settled)) stopped = true;
        return settled;
      }
  );
  const stopBefore = async () => stopped || (await ctx.operatorPause?.stopsHere()) === true;
  const layerResults = sequential
    ? await settleSequentially(nodeThunks, stopBefore)
    : await Promise.allSettled(nodeThunks.map(thunk => thunk()));

  const failed = await aggregateLayerResults(ctx, layer, layerResults, isParallelLayer);
  settledValuesOrThrow(layerResults, ctx.workflowRun.id);

  return { failed, stopped };
}

/**
 * A run continued after a pause had already moved past the nodes that failed before
 * the pause: their dependents ran on the failure. Re-running them would be a retry
 * nobody asked for, and would change what those dependents and any answered wait
 * were computed from, so the failure is replayed as it was. The prior pass's
 * `node_failed` row stays the node's latest record. The replay plan decides which
 * failures replay; `always_run` keeps re-executing.
 */
function replayPriorFailure(ctx: RunLayersContext, node: DagNode): LayerNodeResult {
  const failure = ctx.replayedFailures?.get(node.id);
  if (failure === undefined) {
    throw new Error(`Node '${node.id}' is planned to replay a failure the run did not record`);
  }
  getLog().info(
    { workflowRunId: ctx.workflowRun.id, nodeId: node.id },
    'dag.node_prior_failure_replayed'
  );
  return { nodeId: node.id, output: replayedFailureOutput(failure) };
}

/**
 * Decide whether a node dispatches. Returns the node's settled result when it does not:
 * replayed from a prior pass, or skipped by an enclosing include boundary, its trigger
 * rule, or its `when:` condition. Reuse and replayed failures follow the replay plan; every
 * other node is decided here, on the outputs as they now stand.
 */
async function admitNode(
  ctx: RunLayersContext,
  node: DagNode
): Promise<LayerNodeResult | undefined> {
  const fate = ctx.replayPlan.get(node.id);
  if (fate === undefined) throw new Error(`Node '${node.id}' is missing from the replay plan`);
  const priorCompletedNodes = ctx.priorCompletedNodes;
  if (fate === 'replay_failure') return replayPriorFailure(ctx, node);
  if (fate === 'reuse') {
    if (priorCompletedNodes === undefined) {
      throw new Error(`Node '${node.id}' is planned for reuse without a prior pass`);
    }
    return replayCachedSuccess(ctx, node, priorCompletedNodes);
  }
  const composedBoundaryDecision = checkComposedBlockBoundaries(node, ctx.nodeOutputs, ctx.inputs, {
    loopBodyScopes: ctx.loopBodyScopes,
  });

  // 0. A node the plan could not settle may still reuse its prior success once its
  // dependencies' values are known.
  if (priorCompletedNodes?.has(node.id)) {
    const replayed = await replayPriorSuccess(
      ctx,
      node,
      priorCompletedNodes,
      composedBoundaryDecision
    );
    if (replayed !== undefined) return replayed;
  }

  // 1. Enforce every enclosing include boundary before this node's local rule.
  const triggerDecision =
    composedBoundaryDecision.decision === 'skip'
      ? composedBoundaryDecision
      : checkTriggerRule(node, ctx.nodeOutputs);
  if (triggerDecision.decision === 'skip') {
    return skipNode(ctx, node, triggerDecision.cause, triggerDecision.error);
  }
  assertIncludeSettings(node, ctx, () => checksSettings(ctx.workflowRun));

  // 2. Evaluate when: condition
  if (node.when !== undefined) {
    // This run's named inputs are threaded in so `when: "$INPUTS.mode == 'fast'"`
    // branches on a caller's `with:` value. Without it a sub-run child could READ
    // `$INPUTS.mode` in a prompt but never branch on it — the ref parsed as a node
    // called `INPUTS` and failed the node (#2453 defect 1).
    const { result: conditionPasses, parsed: conditionParsed } = evaluateCondition(
      node.when,
      ctx.nodeOutputs,
      ctx.inputs,
      { loopPrevOutputs: ctx.loopPrevOutputs }
    );
    if (!conditionParsed) {
      const cause: SkipCause = {
        kind: 'condition_parse_error',
        expr: node.when,
      };
      const parseErrMsg = `⚠️ Node '${node.id}': unparseable \`when:\` expression "${node.when}" — node skipped (fail-closed). Check syntax: \`$nodeId.output == 'VALUE'\`, \`$nodeId.output > '5'\`, or compound \`$a.output == 'X' && $b.output != 'Y'\`.`;
      await safeSendMessage(ctx.platform, ctx.conversationId, parseErrMsg, {
        workflowId: ctx.workflowRun.id,
        nodeName: node.id,
      });
      getLog().error(
        { nodeId: node.id, when: node.when },
        'dag_node_skipped_condition_parse_error'
      );
      return skipNode(ctx, node, cause);
    }
    if (!conditionPasses) {
      const cause: SkipCause = { kind: 'condition', expr: node.when };
      getLog().info({ nodeId: node.id, when: node.when }, 'dag_node_skipped_condition');
      return skipNode(ctx, node, cause);
    }
  }
  return suppressFailedLoopInteraction(ctx, node);
}

async function suppressFailedLoopInteraction(
  ctx: RunLayersContext,
  node: DagNode
): Promise<LayerNodeResult | undefined> {
  if (node.kind === 'wait') {
    await ctx.interactionAdmission?.beforeInteraction();
  }
  const origin = ctx.interactionAdmission?.failure();
  if (origin !== undefined && !isLoopNode(node) && canSuspend(node)) {
    const output = await recordNodeState(
      { store: ctx.deps.store, logDir: ctx.logDir },
      finishNodeExecution(beginExecution(ctx, node), {
        status: 'skipped',
        reason: 'trigger_rule',
        cause: { kind: 'upstream_failed', origin },
      })
    );
    return { nodeId: node.id, output };
  }
  return undefined;
}

/**
 * Replay a node's prior-pass success, or record why it re-executes instead: `always_run`,
 * or a dependency whose value changed since (#2402). Undefined when the node re-executes.
 */
async function replayPriorSuccess(
  ctx: RunLayersContext,
  node: DagNode,
  priorCompletedNodes: ReadonlyMap<string, PersistedNodeOutput>,
  composedBoundaryDecision: ReturnType<typeof checkComposedBlockBoundaries>
): Promise<LayerNodeResult | undefined> {
  const fate = priorSuccessFate(
    node,
    composedBoundaryDecision,
    ctx.nodeOutputs,
    priorCompletedNodes,
    ctx.replayedFailures
  );
  switch (fate.kind) {
    case 'always_run':
      await recordAlwaysRunReset(ctx, node, priorCompletedNodes);
      return undefined;
    case 'ineligible':
      return undefined;
    case 'stale':
      await recordPriorCacheInvalidated(ctx, node, priorCompletedNodes, fate.deps);
      deleteSessionsOf(ctx.nodeSessionHandles, node);
      return undefined;
    case 'reuse':
      return replayCachedSuccess(ctx, node, priorCompletedNodes);
  }
}

function formatPriorOutput(
  ctx: RunLayersContext,
  node: DagNode,
  priorCompletedNodes: ReadonlyMap<string, PersistedNodeOutput>
): ReturnType<typeof formatPersistedNodeOutput> {
  return formatPersistedNodeOutput(
    priorCompletedNodes.get(node.id)?.output ?? '',
    ctx.artifactsDir
  );
}

async function recordAlwaysRunReset(
  ctx: RunLayersContext,
  node: DagNode,
  priorCompletedNodes: ReadonlyMap<string, PersistedNodeOutput>
): Promise<void> {
  getLog().info({ nodeId: node.id }, 'dag.node_always_run_resume_forced');
  // The prior value being reset can be arbitrarily large — getDagResumeSnapshot
  // prefers the full spilled text over the bounded preview (#2726), so this
  // audit row must go through the same bounded-preview+spill helper as the
  // primary node_completed/node_skipped_prior_success writers, not the raw text.
  const priorOutput = formatPriorOutput(ctx, node, priorCompletedNodes);
  await recordNodeState(
    { store: ctx.deps.store, logDir: ctx.logDir },
    {
      runId: ctx.workflowRun.id,
      path: ctx.stepNamePrefix + node.id,
      node: describeExecutionNode(node),
      cache: { action: 'reset', prior: persistedExecutionOutput(priorOutput) },
    }
  );
}

async function recordPriorCacheInvalidated(
  ctx: RunLayersContext,
  node: DagNode,
  priorCompletedNodes: ReadonlyMap<string, PersistedNodeOutput>,
  staleDeps: string[]
): Promise<void> {
  // Same rationale as the always_run reset: prior.output can be the full
  // spilled text, so this audit row needs the same bounding (#2726).
  const priorOutput = formatPriorOutput(ctx, node, priorCompletedNodes);
  getLog().info(
    { nodeId: node.id, invalidatingDeps: staleDeps },
    'dag.node_prior_cache_invalidated'
  );
  await recordNodeState(
    { store: ctx.deps.store, logDir: ctx.logDir },
    {
      runId: ctx.workflowRun.id,
      path: ctx.stepNamePrefix + node.id,
      node: describeExecutionNode(node),
      cache: {
        action: 'invalidated',
        invalidatingDeps: staleDeps,
        prior: {
          ...persistedExecutionOutput(priorOutput),
          structured: priorCompletedNodes.get(node.id)?.structuredOutput,
        },
      },
    }
  );
}

async function replayCachedSuccess(
  ctx: RunLayersContext,
  node: DagNode,
  priorCompletedNodes: ReadonlyMap<string, PersistedNodeOutput>
): Promise<LayerNodeResult> {
  getLog().info({ nodeId: node.id }, 'dag.node_skipped_prior_success');
  const skipStepName = ctx.stepNamePrefix + node.id;
  const prior = priorCompletedNodes.get(node.id);
  const priorSkipOutput = replayedOutputPreview(ctx, node, priorCompletedNodes);
  // Return the pre-populated output (already in nodeOutputs)
  const cachedOutput = ctx.nodeOutputs.get(node.id);
  if (cachedOutput === undefined) {
    throw new Error(`Cached output for node '${node.id}' was not pre-populated`);
  }
  if (node.kind === 'workflow' && node.fan_out !== undefined) {
    await reportRefusedFanOutChildren(ctx, node.id, skipStepName, cachedOutput);
  }
  await recordNodeState(
    { store: ctx.deps.store, logDir: ctx.logDir },
    {
      runId: ctx.workflowRun.id,
      path: skipStepName,
      node: describeExecutionNode(node),
      cache: {
        action: 'replayed',
        output: {
          ...persistedExecutionOutput(priorSkipOutput, prior?.output ?? ''),
          structured:
            'structuredOutput' in cachedOutput ? cachedOutput.structuredOutput : undefined,
          declaredOutputPaths:
            'declaredOutputPaths' in cachedOutput ? cachedOutput.declaredOutputPaths : undefined,
        },
      },
    }
  );
  return { nodeId: node.id, output: cachedOutput };
}

/**
 * Preserve incomplete recovery as a preview with its original provenance.
 * Re-spilling that preview would falsely certify it as the full result.
 */
function replayedOutputPreview(
  ctx: RunLayersContext,
  node: DagNode,
  priorCompletedNodes: ReadonlyMap<string, PersistedNodeOutput>
): ReturnType<typeof formatPersistedNodeOutput> {
  const prior = priorCompletedNodes.get(node.id);
  const truncation = prior?.outputTruncation;
  if (!truncation) return formatPriorOutput(ctx, node, priorCompletedNodes);
  return {
    nodeOutput: prior?.output ?? '',
    truncated: true,
    ...(truncation.originalBytes !== null ? { originalBytes: truncation.originalBytes } : {}),
    ...(truncation.spillPath !== null ? { spillPath: truncation.spillPath } : {}),
  };
}

/** Tell the conversation when a replayed fan_out had refused some of its children. */
async function reportRefusedFanOutChildren(
  ctx: RunLayersContext,
  nodeId: string,
  stepName: string,
  cachedOutput: NodeExecutionResult
): Promise<void> {
  const aggregate: unknown =
    'structuredOutput' in cachedOutput && cachedOutput.structuredOutput !== undefined
      ? cachedOutput.structuredOutput
      : JSON.parse(cachedOutput.output);
  if (!Array.isArray(aggregate)) {
    throw new Error(`Cached fan_out node '${nodeId}' aggregate is not a JSON array`);
  }
  const children = await findFanOutChildRuns(ctx.deps.store, ctx.workflowRun.id, stepName);
  const started = new Set(
    children
      .map(child => readSubrunMetadata(child.metadata).childIndex)
      .filter(
        (index): index is number => index !== undefined && index >= 0 && index < aggregate.length
      )
  );
  const refused = aggregate.length - started.size;
  if (refused > 0) {
    await safeSendMessage(
      ctx.platform,
      ctx.conversationId,
      `Skipping fan_out node '${nodeId}': fan-out previously refused ${String(refused)} of ${String(aggregate.length)} children.`,
      { workflowId: ctx.workflowRun.id, nodeName: nodeId }
    );
  }
}

/**
 * Settle a node whose dispatch threw. This dispatch boundary also owns provider/binding
 * preparation failures.
 */
async function recordPreExecutionFailure(
  ctx: RunLayersContext,
  node: DagNode,
  error: unknown
): Promise<LayerNodeResult> {
  // Durable-write rejection and a budget refusal must reach run recovery
  // without becoming a node outcome: a refused node never started.
  if (
    error instanceof TerminalStatusWriteError ||
    error instanceof NodeEventWriteError ||
    error instanceof RunBudgetRefusedError
  )
    throw error;

  const err = error as Error;
  const workflowRunId = ctx.workflowRun.id;
  getLog().error({ err, workflowRunId, nodeId: node.id }, 'dag_node_pre_execution_failed');
  // Before the node's execution began, this is a preparation fault (provider,
  // binding, session source). After it, the executor itself threw something
  // it did not classify, such as a store read failing between iterations.
  const failureKind = ctx.currentExecution === undefined ? 'config' : 'unknown';
  const failed = await recordNodeState(
    { store: ctx.deps.store, logDir: ctx.logDir },
    finishNodeExecution(
      ctx.currentExecution ?? beginExecution(ctx, node),
      { status: 'failed', error: err.message, failureKind },
      {
        output: { text: '' },
        diagnostics: isNodeContextResume(node.context)
          ? { sessionSourceNodeId: node.context.resume }
          : undefined,
      }
    )
  );
  // The attempt is recorded so it does not read as running; the run itself is
  // released once the layer settles.
  if (error instanceof RunSourceUnreadableError) throw error;
  await safeSendMessage(
    ctx.platform,
    ctx.conversationId,
    `Node '${node.id}' failed before execution: ${recordedNodeError(failed)}`,
    { workflowId: workflowRunId, nodeName: node.id }
  );
  return {
    nodeId: node.id,
    output: failed,
  };
}

/**
 * Fold one layer's settled results into the run context: outputs, usage, session
 * cursors, and typed artifacts. Returns whether any node in the layer failed.
 */
async function aggregateLayerResults(
  ctx: RunLayersContext,
  layer: readonly DagNode[],
  layerResults: readonly PromiseSettledResult<LayerNodeResult>[],
  isParallelLayer: boolean
): Promise<boolean> {
  const nodeById = new Map(layer.map(n => [n.id, n]));
  const bodyNodeIds = new Set(ctx.layers.flat().map(n => n.id));
  let layerHadFailure = false;
  for (const result of layerResults) {
    if (result.status !== 'fulfilled') continue;
    const { nodeId, output } = result.value;
    const node = nodeById.get(nodeId);
    addNodeUsage(ctx, result.value);
    ctx.nodeOutputs.set(nodeId, output);
    recordSessionCursors(ctx, result.value, node, bodyNodeIds);
    if (output.state === 'completed' && node?.output_type) {
      await writeTypedArtifacts(ctx, node, node.output_type, output.output);
    }
    advanceSequentialSession(ctx, result.value, node, isParallelLayer);
    if (output.state === 'failed') layerHadFailure = true;
  }
  return layerHadFailure;
}

// SINGLE aggregation point for this segment's run-level usage: the run
// row's persisted totals and the transcript. Per-node cost/tokens must be
// summed here and ONLY here. Terminal telemetry does not read this: it
// folds the persisted node events (getDagResumeSnapshot) across segments.
function addNodeUsage(ctx: RunLayersContext, { nodeId, output }: LayerNodeResult): void {
  ctx.totalCostPartial ||= output.costPartial;
  if (output.costUsd !== undefined) {
    // Checked at the single aggregation point, so one bad node costs only its own contribution.
    const cost = reportedCostUsd(output.costUsd);
    if (cost !== undefined) {
      ctx.totalCostUsd = (ctx.totalCostUsd ?? 0) + cost;
    } else {
      getLog().warn({ nodeId, costUsd: output.costUsd }, 'dag.usage_cost_invalid_ignored');
    }
  }
  ctx.totalTokensUnknown ||= output.tokensUnknown === true;
  if (ctx.totalTokensUnknown) {
    ctx.totalTokens = undefined;
  } else if (output.tokens !== undefined) {
    ctx.totalTokens = sumTokenUsage(
      [...(ctx.totalTokens !== undefined ? [ctx.totalTokens] : []), output.tokens],
      { nodeId }
    );
  }
}

/** A completed node's session, when its provider attested it. */
function completedSession({
  output,
  sessionProvider,
  sessionModel,
  sessionRecord,
}: LayerNodeResult): SessionCursor | undefined {
  if (output.state !== 'completed' || output.sessionId === undefined) return undefined;
  if (sessionProvider === undefined) return undefined;
  return {
    sessionId: output.sessionId,
    provider: sessionProvider,
    ...(sessionModel !== undefined ? { model: sessionModel } : {}),
    ...(output.turnId !== undefined ? { turnId: output.turnId } : {}),
    ...sessionRecord,
  };
}

function recordSessionCursors(
  ctx: RunLayersContext,
  result: LayerNodeResult,
  node: DagNode | undefined,
  bodyNodeIds: ReadonlySet<string>
): void {
  const session = completedSession(result);
  if (session === undefined) return;
  if (session.turnId !== undefined) ctx.latestTurns?.set(session.sessionId, session.turnId);
  if (ctx.nodeSessionHandles !== undefined && ctx.forkableSessionNodeIds?.has(result.nodeId)) {
    ctx.nodeSessionHandles.set(result.nodeId, session);
  }
  if (node && ownsBodySessionCursor(node, bodyNodeIds)) {
    ctx.bodySessionCursors?.set(result.nodeId, session);
  }
}

// Typed artifact: when a node declares `output_type`, persist its output
// as a typed sidecar so other nodes and later runs can locate it by type.
// The writer keeps top-level node paths stable and qualifies loop body
// paths with ctx.loopPath. Best-effort — a metadata write must never
// fail an otherwise-successful node.
async function writeTypedArtifacts(
  ctx: RunLayersContext,
  node: DagNode,
  outputType: string,
  content: string
): Promise<void> {
  const meta = {
    nodeId: node.id,
    outputType,
    runId: ctx.workflowRun.id,
    producedAt: new Date().toISOString(),
    ...(ctx.loopPath.length > 0 ? { loopGroupPath: ctx.loopPath } : {}),
  };
  try {
    await writeNodeArtifact(ctx.artifactsDir, meta, content);
  } catch (err) {
    getLog().warn(
      { err: err as Error, nodeId: node.id, workflowRunId: ctx.workflowRun.id },
      'artifacts.write_failed'
    );
  }
  // Scope mirror (#1846): persistence-participating nodes also write their
  // typed sidecar into the stable `scopes/<workflow>/<scope>/` dir, so the
  // NEXT invocation can recover this output by reference if its persisted
  // session comes back cold. Per-node files; concurrent same-scope runs are
  // last-writer-wins for a given node. Best-effort, like the run-dir write.
  if (!ctx.scopeArtifactsDir || !nodeUsesPersistedScope(node, ctx.workflowPersistSessions)) return;
  try {
    await writeNodeArtifact(ctx.scopeArtifactsDir, meta, content);
  } catch (err) {
    getLog().warn(
      {
        err: err as Error,
        nodeId: node.id,
        workflowRunId: ctx.workflowRun.id,
        scopeArtifactsDir: ctx.scopeArtifactsDir,
      },
      'artifacts.scope_write_failed'
    );
  }
}

function advanceSequentialSession(
  ctx: RunLayersContext,
  result: LayerNodeResult,
  node: DagNode | undefined,
  isParallelLayer: boolean
): void {
  const { output } = result;
  if (output.state !== 'completed' || isParallelLayer || output.sessionId === undefined) return;
  // Include expansion decides which block nodes start fresh from the same predicate,
  // so a node kind moves the cursor here only once it is counted there too.
  if (node === undefined || !startsSequentialSession(node)) return;
  // Tag the cursor with the provider that created the session (#1992). A session
  // id from a path that can't attest its provider is never threaded — fail-safe:
  // a fresh downstream session beats a guaranteed-broken cross-provider resume.
  ctx.lastSequentialSession = completedSession(result);
}

/**
 * Check for non-running status between DAG layers (cancellation, deletion, pause).
 * True when the walk stops here.
 */
async function stopsBetweenLayers(ctx: RunLayersContext, layerIdx: number): Promise<boolean> {
  const dagStatus = await readRunStatusAtBoundary(
    ctx.deps.store,
    ctx.workflowRun.id,
    ctx.stepNamePrefix + ctx.layers[layerIdx].map(node => node.id).join(', ')
  );
  if (runAcceptsWork(dagStatus, ctx.claimedWorkPausePolicy)) {
    if (dagStatus === 'paused') {
      getLog().debug(
        { workflowRunId: ctx.workflowRun.id, layerIdx, totalLayers: ctx.layers.length },
        'dag.claimed_work_continues_through_parent_pause'
      );
    }
    return false;
  }
  const effectiveStatus = dagStatus ?? 'deleted';
  getLog().info(
    {
      workflowRunId: ctx.workflowRun.id,
      layerIdx,
      totalLayers: ctx.layers.length,
      status: effectiveStatus,
    },
    'dag.stop_detected_between_layers'
  );
  // Paused is intentional (a wait): its notice was already sent
  if (effectiveStatus !== 'paused') {
    await safeSendMessage(
      ctx.platform,
      ctx.conversationId,
      `⚠️ **Workflow stopped** (${effectiveStatus}): DAG execution stopped after layer ${String(layerIdx + 1)}/${String(ctx.layers.length)}`,
      { workflowId: ctx.workflowRun.id }
    );
  }
  return true;
}
