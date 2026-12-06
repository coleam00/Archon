/**
 * The layer walker: runs a DAG's (or subgraph's) topological layers, deciding per node
 * whether it is replayed from a prior pass, skipped, or dispatched, and folding each
 * layer's results into the shared run context.
 */
import { observeReturnsCheckout } from '../run-result';
import { ParentStatusReadError } from '../parent-status-read';
import { isWorkflowExecutionInterruption } from '../execution-interruption';
import { peerAdmissions } from '../interaction-admission';
import { findFanOutChildRuns } from './nodes/workflow/fan-out-children';
import { finishNodeExecution, describeExecutionNode } from '../node-execution';
import { NodeEventWriteError, recordNodeState } from '../node-event-write';
import type { DagNode, SessionCursor, SkipCause } from '../schemas';
import {
  canSuspend,
  nodeUsesPersistedScope,
  readSubrunMetadata,
  isNodeContextResume,
  startsSequentialSession,
} from '../schemas';
import type { PersistedNodeOutput } from '../store';
import type { NodeExecutionResult } from '../node-record-serialization';
import { RunBudgetRefusedError } from '../run-budget';
import { TerminalStatusWriteError } from '../terminal-status-write';
import { evaluateCondition } from '../condition-evaluator';
import { writeNodeArtifact } from '../artifacts-index';
import { safeSendMessage } from '../platform-messages';
import { getLog } from './log';
import { incrementalLoopUsage, sumTokenUsage } from './usage';
import { RunSourceUnreadableError, settleSequentially, settledValuesOrThrow } from './node-source';
import type { OperatorPauseBoundary } from './operator-pause-boundary';
import { reachedUnknownOutcome } from './unknown-outcome';
import {
  beginExecution,
  ownsBodySessionCursor,
  type LayerNodeResult,
  type RunLayersContext,
  walkInvocation,
} from './run-context';
import { resolveRunInputs } from './references';
import { formatPersistedNodeOutput, persistedExecutionOutput } from './node-output';
import {
  type GuardedLayer,
  isCheckoutGuarded,
  newGuardedLayer,
  settleGuardedLayer,
} from './checkout-guard';
import { checkComposedBlockBoundaries, checkTriggerRule } from './trigger-rule';
import { skipNode } from './skip-node';
import { dispatchNode } from './dispatch';
import { nodePackDir } from '../pack-dir';
import { runWithPackDir } from '../workflow-variables';
import { releaseAdmittedScratch, releaseInvocationScratch, runInNodeScratch } from './node-scratch';
import { getStaleCachedDependencies } from './stale-dependencies';
/**
 * Walk the topological `layers` of a DAG (or subgraph), executing each layer's nodes
 * concurrently within each admission phase, aggregating results into `ctx.nodeOutputs` and usage into
 * `ctx`. Stops early (returns) on a non-running run state (paused/cancelled/deleted) or once a
 * node failed over an unknown outcome — the caller always proceeds to its own terminal tally.
 * The top-level walk also stops at `pause`: before each layer dispatches, or before the
 * next node of a layer it runs one node at a time.
 *
 * Shared by the top-level DAG, `executeLoopGroupNode`'s per-iteration body and each
 * composed fan-out instance; `ctx.stepNamePrefix` is empty for the top-level DAG.
 */
export async function runLayers(
  ctx: RunLayersContext,
  pause?: OperatorPauseBoundary
): Promise<void> {
  // nodeOutputs + accumulators + lastSequentialSession are mutated in place on `ctx`.

  for (let layerIdx = 0; layerIdx < ctx.layers.length; layerIdx++) {
    if (ctx.containerPause?.publish && ctx.claimedWorkPausePolicy !== 'finish_through_parent_pause')
      break;
    await ctx.toolAttention.refresh();
    if (await pause?.stopsHere()) break;
    const layer = ctx.layers[layerIdx];
    const stopped = await runLayer(ctx, layer, layerIdx, pause);

    if (stopped || pause?.reached || (await stopsBetweenLayers(ctx, layerIdx))) break;
  }
}

async function runLayer(
  ctx: RunLayersContext,
  layer: readonly DagNode[],
  layerIdx: number,
  pause: OperatorPauseBoundary | undefined
): Promise<boolean> {
  const isParallelLayer = layer.length > 1;

  if (isParallelLayer) {
    ctx.lastSequentialSession = undefined; // reset — parallel nodes can't share sessions
  }

  // Build a thunk per node so the layer can run either concurrently or strictly
  // sequentially within an admission phase. The `mutates_checkout: false` assertion snapshots before and
  // asserts after a node's own execution, so when a guarded node shares the layer
  // with any node that isn't checkout-guarded (including loop/loop_group/workflow
  // siblings whose internal execution would overlap the window), that sibling's
  // legitimate write would be blamed on the guarded node: such a mixed layer runs
  // sequentially. A layer of guarded nodes only runs concurrently, since no node in
  // it may write: a new untracked file there is some guarded node's scratch, moved once
  // the phase settles, and any other change fails every node whose window it landed
  // in, its error naming the siblings.
  const guardedCount = layer.filter(isCheckoutGuarded).length;
  const serializeLayer = guardedCount > 0 && guardedCount < layer.length;
  // A nested interaction can persist a pause before its ordinary sibling settles.
  // Settle ordinary peers first inside loop bodies so admission sees their failures.
  const phases = ctx.interactionAdmission
    ? [layer.filter(node => !canSuspend(node)), layer.filter(canSuspend)]
    : [layer];
  for (const phase of phases) {
    if (ctx.containerPause?.publish && ctx.claimedWorkPausePolicy !== 'finish_through_parent_pause')
      break;
    if (pause?.reached) break;
    const { failed, stopped } = await runLayerPhase(
      ctx,
      phase,
      isParallelLayer,
      serializeLayer,
      pause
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
  pause: OperatorPauseBoundary | undefined
): Promise<{ failed: boolean; stopped: boolean }> {
  const peers =
    ctx.interactionAdmission && layer.some(canSuspend)
      ? peerAdmissions(ctx.interactionAdmission, layer.length)
      : undefined;
  // Mixed checkout guards still require sequential execution within each phase.
  const sequential = serializeLayer && layer.some(isCheckoutGuarded);
  const mayRun = sequential ? undefined : new Set(layer.map(node => node.id));
  // Scratch a guarded node leaves is moved only when no node that might own it still
  // runs: after the whole phase when its nodes run concurrently, otherwise right after
  // the node, before anything else touches the checkout. A concurrent phase that holds a
  // guarded node holds only guarded nodes (a mixed layer runs one node at a time).
  const concurrent = !sequential && layer.length > 1;
  const sharedGuardedLayer = concurrent ? newGuardedLayer(ctx) : undefined;
  // A nested walk run beside a sibling that may write is not alone in the checkout.
  const checkoutExclusive =
    ctx.checkoutExclusive && (!concurrent || layer.every(isCheckoutGuarded));
  let stopped = false; // a node failed over an unknown outcome: nothing queued starts
  const nodeThunks = layer.map(
    (node, index): (() => Promise<LayerNodeResult>) =>
      async (): Promise<LayerNodeResult> => {
        const invocation = walkInvocation(ctx, node.id);
        const guardedLayer = sharedGuardedLayer ?? newGuardedLayer(ctx);
        const nodeCtx: RunLayersContext = {
          ...ctx,
          checkoutExclusive,
          currentExecution: undefined,
          interactionAdmission: peers?.[index].admission ?? ctx.interactionAdmission,
          guardedLayer,
          nodeInvocation: invocation,
        };
        let settled: LayerNodeResult;
        try {
          const admitted = await admitNode(nodeCtx, node);
          if (admitted !== undefined) mayRun?.delete(node.id);
          if (admitted !== undefined) {
            await releaseAdmittedScratch(
              nodeCtx,
              node,
              invocation.id,
              admitted,
              ctx.priorCompletedNodes
            );
          }
          const dispatched =
            admitted ??
            (await runInNodeScratch(nodeCtx, node, invocation.id, async () =>
              runWithPackDir(
                await nodePackDir(nodeCtx.workflowSourceRoots, nodeCtx.workflowPack, node),
                () => dispatchNode(nodeCtx, node, isParallelLayer)
              )
            ));
          const result =
            sharedGuardedLayer === undefined
              ? withSettled(dispatched, await settleScratch(nodeCtx, guardedLayer))
              : dispatched;
          if (admitted === undefined)
            await observeReturnsCheckout(nodeCtx, node.id, result.output, mayRun);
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
        // Outside the handler: never over the node's record. Only true assigns: no peer clears it.
        if (await reachedUnknownOutcome(ctx, node, settled)) stopped = true;
        return settled;
      }
  );
  const stopBefore = async () => stopped || (pause !== undefined && (await pause.stopsHere()));
  const settledResults = sequential
    ? await settleSequentially(nodeThunks, stopBefore)
    : await Promise.allSettled(nodeThunks.map(thunk => thunk()));
  let layerResults = settledResults;
  if (sharedGuardedLayer !== undefined) {
    const amended = await settleScratch(ctx, sharedGuardedLayer);
    // The thunks published their own failures; publish these before the next phase.
    for (const nodeId of amended.keys()) ctx.interactionAdmission?.failed(nodeId);
    layerResults = settledResults.map(r =>
      r.status === 'fulfilled' ? { ...r, value: withSettled(r.value, amended) } : r
    );
  }

  const failed = await aggregateLayerResults(ctx, layer, layerResults, isParallelLayer);
  settledValuesOrThrow(layerResults, ctx.workflowRun.id);

  return { failed, stopped };
}

/** Move a guarded layer's scratch once its nodes have settled: the nodes it failed. */
function settleScratch(
  ctx: RunLayersContext,
  layer: GuardedLayer
): Promise<ReadonlyMap<string, NodeExecutionResult>> {
  return settleGuardedLayer(layer, ctx.cwd, ctx.deps, ctx.logDir, ctx.artifactsDir);
}

/** A node's result after its layer settled: the amended failure in place of its success. */
function withSettled(
  result: LayerNodeResult,
  amended: ReadonlyMap<string, NodeExecutionResult>
): LayerNodeResult {
  const output = amended.get(result.nodeId);
  return output === undefined ? result : { ...result, output };
}

/**
 * A run continued after a pause had already moved past the nodes that failed before
 * the pause: their dependents ran on the failure. Re-running them would be a retry
 * nobody asked for, and would change what those dependents and any answered wait
 * were computed from, so the failure is replayed as it was. The prior pass's
 * `node_failed` row stays the node's latest record. `always_run` keeps re-executing.
 */
function replayPriorFailure(ctx: RunLayersContext, node: DagNode): LayerNodeResult | undefined {
  const failure = ctx.replayedFailures?.get(node.id);
  if (failure === undefined || node.always_run) return undefined;
  getLog().info(
    { workflowRunId: ctx.workflowRun.id, nodeId: node.id },
    'dag.node_prior_failure_replayed'
  );
  return {
    nodeId: node.id,
    output: {
      state: 'failed',
      output: '',
      error: failure.error,
      ...(failure.failureKind !== undefined ? { failureKind: failure.failureKind } : {}),
    },
  };
}

/**
 * Decide whether a node dispatches. Returns the node's settled result when it does not:
 * replayed from a prior pass, or skipped by an enclosing include boundary, its trigger
 * rule, or its `when:` condition.
 */
async function admitNode(
  ctx: RunLayersContext,
  node: DagNode
): Promise<LayerNodeResult | undefined> {
  // A prior success is reusable only while every enclosing include is still active.
  // Unlike ordinary node-local rules, a composed boundary governs the whole block,
  // so resume must not let a stale completed descendant cross a newly-false gate.
  const replayedFailure = replayPriorFailure(ctx, node);
  if (replayedFailure !== undefined) return replayedFailure;
  const priorCompletedNodes = ctx.priorCompletedNodes;
  const composedBoundaryDecision = checkComposedBlockBoundaries(
    node,
    ctx.nodeOutputs,
    resolveRunInputs(ctx.workflowRun),
    {
      loopBodyScopes: ctx.loopBodyScopes,
    }
  );

  // 0. Skip if this node completed successfully in a prior run (resume path),
  // unless its composed boundary is now inactive. `always_run: true` opts the
  // node out of resume caching and re-executes it.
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

  // 2. Evaluate when: condition
  if (node.when !== undefined) {
    // This run's named inputs are threaded in so `when: "$INPUTS.mode == 'fast'"`
    // branches on a caller's `with:` value. Without it a sub-run child could READ
    // `$INPUTS.mode` in a prompt but never branch on it — the ref parsed as a node
    // called `INPUTS` and failed the node (#2453 defect 1).
    const { result: conditionPasses, parsed: conditionParsed } = evaluateCondition(
      node.when,
      ctx.nodeOutputs,
      resolveRunInputs(ctx.workflowRun),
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
  if (node.kind === 'gate' || node.kind === 'wait') {
    await ctx.interactionAdmission?.beforeInteraction();
  }
  const origin = ctx.interactionAdmission?.failure();
  if (origin !== undefined && node.kind !== 'loop_group' && canSuspend(node)) {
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
  if (node.always_run) {
    await recordAlwaysRunReset(ctx, node, priorCompletedNodes);
    return undefined;
  }
  if (!priorSuccessIsEligible(ctx, node, composedBoundaryDecision)) return undefined;
  // #2402 — a cached prior-success skip is only safe when every
  // dependency's current value still matches the prior snapshot.
  // If any dep re-ran during this resume (e.g. an `always_run: true`
  // upstream forced a re-execution, or any dep produced fresh
  // output), the cached value reflects the OLD dep output and would
  // otherwise report success over stale synthesis. Invalidate and
  // fall through to a fresh execution instead.
  const staleDeps = getStaleCachedDependencies(
    node,
    ctx.nodeOutputs,
    priorCompletedNodes,
    ctx.replayedFailures
  );
  if (staleDeps.length > 0) {
    await recordPriorCacheInvalidated(ctx, node, priorCompletedNodes, staleDeps);
    return undefined;
  }
  return replayCachedSuccess(ctx, node, priorCompletedNodes);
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

function priorSuccessIsEligible(
  ctx: RunLayersContext,
  node: DagNode,
  composedBoundaryDecision: ReturnType<typeof checkComposedBlockBoundaries>
): boolean {
  if (composedBoundaryDecision.decision !== 'run') return false;
  // A join cached before failure-cascade skips blocked this rule must
  // satisfy its current eligibility before that success can be reused.
  return (
    node.trigger_rule !== 'none_failed_min_one_success' ||
    checkTriggerRule(node, ctx.nodeOutputs).decision === 'run'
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
  // This dispatch boundary also owns provider/binding preparation failures.
  // Durable-write rejection and a budget refusal must reach run recovery
  // without becoming a node outcome: a refused node never started.
  if (
    error instanceof TerminalStatusWriteError ||
    error instanceof NodeEventWriteError ||
    error instanceof RunBudgetRefusedError
  )
    throw error;

  const err = error as Error;
  getLog().error({ err, nodeId: node.id }, 'dag_node_pre_execution_failed');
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
    `Node '${node.id}' failed before execution: ${err.message}`,
    { workflowId: ctx.workflowRun.id, nodeName: node.id }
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
  const execution = output.execution;
  const prior =
    execution === undefined ? undefined : ctx.loopUsageBaselines?.get(execution.invocation.id);
  const usage = incrementalLoopUsage(output, prior);
  ctx.totalCostPartial ||= output.costPartial;
  if (usage.costUsd !== undefined) {
    // Same guard as tokens below, and for the same reason: cost comes from
    // providers (incl. community ones), and one NaN poisons the run total for
    // every other node — NaN > 0 is false, so the cost is dropped from the run
    // row with no trace. Exactly the silent loss #2469 exists to
    // remove. Guarded here, at the single aggregation point, so one bad node
    // costs only its own contribution.
    if (Number.isFinite(usage.costUsd)) {
      ctx.totalCostUsd = (ctx.totalCostUsd ?? 0) + usage.costUsd;
    } else {
      getLog().warn({ nodeId, costUsd: output.costUsd }, 'dag.usage_cost_non_finite_ignored');
    }
  }
  ctx.totalTokensUnknown ||= output.tokensUnknown === true;
  if (ctx.totalTokensUnknown) {
    ctx.totalTokens = undefined;
  } else if (usage.tokens !== undefined) {
    ctx.totalTokens = sumTokenUsage(
      [...(ctx.totalTokens !== undefined ? [ctx.totalTokens] : []), usage.tokens],
      { nodeId }
    );
  }
}

/** A completed node's session, when its provider attested it. */
function completedSession({
  output,
  sessionProvider,
  sessionModel,
}: LayerNodeResult): SessionCursor | undefined {
  if (output.state !== 'completed' || output.sessionId === undefined) return undefined;
  if (sessionProvider === undefined) return undefined;
  return {
    sessionId: output.sessionId,
    provider: sessionProvider,
    ...(sessionModel !== undefined ? { model: sessionModel } : {}),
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
  if (ctx.nodeSessionHandles !== undefined && ctx.namedResumeSourceIds?.has(result.nodeId)) {
    ctx.nodeSessionHandles.set(result.nodeId, session);
  }
  if (node && ownsBodySessionCursor(node, bodyNodeIds)) {
    ctx.bodySessionCursors?.set(result.nodeId, session);
  }
}

// Typed artifact: when a node declares `output_type`, persist its output
// as a typed sidecar so other nodes and later runs can locate it by type.
// The writer keeps top-level node paths stable and qualifies loop body
// paths with ctx.loopGroupPath. Best-effort — a metadata write must never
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
    ...(ctx.loopGroupPath.length > 0 ? { loopGroupPath: ctx.loopGroupPath } : {}),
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
  let dagStatus;
  try {
    dagStatus = await ctx.deps.store.getWorkflowRunStatus(ctx.workflowRun.id);
  } catch (statusErr) {
    throw new ParentStatusReadError(
      ctx.workflowRun.id,
      ctx.stepNamePrefix + ctx.layers[layerIdx].map(node => node.id).join(', '),
      statusErr
    );
  }
  if (dagStatus === null || dagStatus !== 'running') {
    const effectiveStatus = dagStatus ?? 'deleted';
    if (
      effectiveStatus === 'paused' &&
      ctx.claimedWorkPausePolicy === 'finish_through_parent_pause'
    ) {
      getLog().debug(
        { workflowRunId: ctx.workflowRun.id, layerIdx, totalLayers: ctx.layers.length },
        'dag.claimed_work_continues_through_parent_pause'
      );
      return false;
    }
    getLog().info(
      {
        workflowRunId: ctx.workflowRun.id,
        layerIdx,
        totalLayers: ctx.layers.length,
        status: effectiveStatus,
      },
      'dag.stop_detected_between_layers'
    );
    // Paused is intentional (approval gate) — the approval message was already sent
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
  return false;
}
