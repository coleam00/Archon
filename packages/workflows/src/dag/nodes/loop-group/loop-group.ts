import { isWorkflowExecutionInterruption } from '../../../execution-interruption';
import { safeSendMessage } from '../../../platform-messages';
import { describeUnmetCompletion } from '../../../executor-shared';
import { finishNodeExecution } from '../../../node-execution';
import { serializeNodeOutput, type NodeExecutionResult } from '../../../node-record-serialization';
import { type NodeExecutionRecord } from '../../../schemas/node-execution';
import { NodeEventWriteError, recordNodeState } from '../../../node-event-write';
import type { DagNode, LoopGroupNode, NodeOutput } from '../../../schemas';
import { nodeInvocationKey } from '../../../node-record-reader';
import { loopBodyStepNamePrefix, resolvedBodyNodes } from '../../../graph-plan';
import { type ModelAliasPreset, type TierName } from '../../../model-validation';
import { getLog } from '../../log';
import { RunSourceUnreadableError } from '../../node-source';
import { beginExecution, forkableHandle, type RunLayersContext } from '../../run-context';
import { groupExports, resolveResumeLineage } from '../../resume-lineage';
import type {
  InterruptedIteration,
  LoopGroupBodyResult,
  LoopGroupRun,
  LoopGroupProgress,
} from './loop-group-state';
import {
  completeEscalatedResume,
  completeInterruptedRound,
  finalizeGroupOnBareApprove,
  initialLoopGroupState,
  readLoopGroupResume,
  restoreLoopPrevOutputs,
  resumeTerminalWait,
} from './resume';
import { completeLoopGroup, runLoopGroupIteration } from './iteration';
import { findInterruptedIteration, restorePreviousIteration } from './previous-iteration';
import { releasePausedIterationScratch } from '../../node-scratch';

/**
 * Execute a loop-group node — runs a multi-node sub-DAG body repeatedly until a
 * completion condition (`until` signal in the iteration's output, and/or
 * `until_bash` exit code) or `max_iterations`.
 *
 * Mirrors {@link executeLoopNode} at subgraph granularity: each iteration runs the body's
 * topological layers via {@link runLayers} against a fresh scoped `nodeOutputs` map. The
 * body is a sealed sub-DAG. Every persisted body event — both runLayers' own control
 * events (skip/trigger_rule/when) AND the node executors' lifecycle events
 * (node_started/node_completed/node_failed, and tool/task/hook activity) — is namespaced
 * `{groupId}.{nodeId}` via `stepNamePrefix`, composing across nested groups; body node
 * lifecycle rows also carry the current `iteration` in their `data` (#2090). The in-process
 * emitter payloads stay raw (unprefixed nodeId) so live SSE/CLI consumers are unaffected.
 * `$LOOP_PREV.<id>.output` refs in body prompts resolve against a snapshot of the
 * *previous* iteration's body outputs (empty on iteration 1).
 *
 * `$groupId.output` (visible to the outer DAG) = the final iteration's output, chosen by
 * `loopGroupIterationOutput`.
 *
 * Key behaviors:
 * - Returns NodeExecutionResult (not void) — the outer DAG executor owns run lifecycle
 * - Loop is encapsulated inside this one node; the outer DAG stays acyclic
 * - Usage (cost/tokens) is summed across iterations and returned on the final result,
 *   so the outer `runLayers` aggregates the group as one node's worth of usage
 */
export async function executeLoopGroupNode(
  ctx: RunLayersContext,
  node: LoopGroupNode,
  workflowProvider: string | undefined,
  workflowModel: string | undefined,
  workflowTier: TierName | undefined,
  workflowPreset: ModelAliasPreset | undefined
): Promise<NodeExecutionResult> {
  const execution = beginExecution(ctx, node);
  await recordNodeState(
    { store: ctx.deps.store, logDir: ctx.logDir },
    {
      ...execution,
      lifecycle: { status: 'started' },
    }
  );
  const progress: LoopGroupProgress = { usage: {}, lastStartedIteration: 0 };
  let result: LoopGroupBodyResult;
  try {
    result = await executeLoopGroupBody(
      ctx,
      node,
      execution,
      progress,
      workflowProvider,
      workflowModel,
      workflowTier,
      workflowPreset
    );
  } catch (error) {
    // These interruptions leave lifecycle ownership to run recovery.
    if (
      isWorkflowExecutionInterruption(error) ||
      error instanceof NodeEventWriteError ||
      error instanceof RunSourceUnreadableError
    )
      throw error;
    const err = error instanceof Error ? error : new Error(String(error));
    getLog().error({ err, nodeId: node.id }, 'loop_group_node.execution_failed');
    result = {
      state: 'failed',
      output: '',
      error: err.message,
      failureKind: 'unknown',
      ...progress.usage,
      loopIterations: progress.lastStartedIteration,
    };
    await safeSendMessage(
      ctx.platform,
      ctx.conversationId,
      `Loop-group node '${node.id}' failed: ${err.message}`,
      { workflowId: ctx.workflowRun.id, nodeName: node.id }
    );
  }
  return recordGroupResult(ctx, execution, result);
}

async function recordGroupResult(
  ctx: RunLayersContext,
  execution: NodeExecutionRecord,
  result: LoopGroupBodyResult
): Promise<NodeExecutionResult> {
  if (result.execution?.lifecycle.status === 'suspended') return result;
  let lifecycle: Parameters<typeof finishNodeExecution>[1];
  switch (result.state) {
    case 'failed':
      lifecycle = {
        status: 'failed',
        error: result.error,
        ...(result.failureKind !== undefined ? { failureKind: result.failureKind } : {}),
        ...(result.providerFailure !== undefined
          ? { providerFailure: result.providerFailure }
          : {}),
      };
      break;
    case 'skipped':
      lifecycle = { status: 'skipped', reason: 'trigger_rule', cause: result.cause };
      break;
    case 'running': {
      const suspensionPoint = result.suspensionPoint;
      // A deferred body gate or terminal wait leaves the group running with its usage.
      if (suspensionPoint === undefined) return runningGroupOutput(execution, result);
      lifecycle = { status: 'suspended', point: suspensionPoint };
      break;
    }
    default:
      lifecycle = { status: 'completed' };
  }

  return recordNodeState(
    { store: ctx.deps.store, logDir: ctx.logDir },
    finishNodeExecution(execution, lifecycle, {
      output: {
        text: result.output,
        ...('structuredOutput' in result ? { structured: result.structuredOutput } : {}),
      },
      costUsd: result.costUsd,
      costPartial: result.costPartial,
      tokens: result.tokens,
      tokensUnknown: result.tokensUnknown,
      diagnostics: {
        loopIterations: result.loopIterations,
        ...(result.maxIterations !== undefined ? { maxIterations: result.maxIterations } : {}),
        ...(result.sessionDroppedBranches !== undefined
          ? { sessionDroppedBranches: result.sessionDroppedBranches }
          : {}),
      },
    })
  );
}

function runningGroupOutput(
  execution: NodeExecutionRecord,
  result: LoopGroupBodyResult
): NodeExecutionResult {
  return {
    ...serializeNodeOutput(execution),
    ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
    ...(result.costPartial ? { costPartial: true } : {}),
    ...(result.tokens !== undefined ? { tokens: result.tokens } : {}),
    ...(result.tokensUnknown ? { tokensUnknown: true } : {}),
  };
}

function releasePausedIteration({ ctx, node, resume }: LoopGroupRun): Promise<void> {
  return releasePausedIterationScratch(
    ctx,
    node,
    resume.resumeIteration,
    // The legacy interactive gate's execution is the group's own, which is still running.
    resume.isEscalatedGateResume ? resume.loopGateMeta?.execution?.invocation.id : undefined
  );
}

async function executeLoopGroupBody(
  ctx: RunLayersContext,
  node: LoopGroupNode,
  execution: NodeExecutionRecord,
  progress: LoopGroupProgress,
  workflowProvider: string | undefined,
  workflowModel: string | undefined,
  workflowTier: TierName | undefined,
  workflowPreset: ModelAliasPreset | undefined
): Promise<LoopGroupBodyResult> {
  const { workflowRun } = ctx;
  const bodyNodes = resolvedBodyNodes(node.loop_group);
  const msgContext = { workflowId: workflowRun.id, nodeName: node.id };
  const stepName = ctx.stepNamePrefix + node.id;
  const run: LoopGroupRun = {
    ctx,
    node,
    bodyNodes,
    stepName,
    bodyStepNamePrefix: loopBodyStepNamePrefix(stepName),
    directBodyIds: new Set(bodyNodes.map(n => n.id)),
    msgContext,
    execution,
    progress,
    workflowProvider,
    workflowModel,
    workflowTier,
    workflowPreset,
    resume: readLoopGroupResume(
      ctx,
      node,
      bodyNodes,
      stepName,
      progress,
      await readInterruptedIteration(ctx, node, bodyNodes, stepName)
    ),
  };
  const result = await runGroupBody(run);
  if (result.state !== 'completed') return result;
  const dropped = await publishGroupExports(run);
  return dropped.length > 0 ? { ...result, sessionDroppedBranches: dropped } : result;
}

/**
 * A completed group counts as a resumer for the nodes after it (#6470): for each outside
 * source it publishes the session `groupExports` resolves from what its owners forked.
 * At top level the export becomes a handle and a checkpoint row, which run resume restores
 * once the group completed. Inside an enclosing body it is a handle of the current
 * iteration, and for a source outside that body it also joins the body's owner cursors,
 * which every pause of the enclosing group persists, so it survives an approval there. A
 * failed or suspended group exports nothing.
 */
async function publishGroupExports({ ctx, node, resume }: LoopGroupRun): Promise<string[]> {
  const scopeNodes = ctx.layers.flat();
  const { exports, dropped } = groupExports(node, resume.bodySessionCursors, sourceId => {
    const { forkKey } = resolveResumeLineage(
      scopeNodes,
      node.id,
      sourceId,
      key => forkableHandle(ctx, key) !== undefined,
      ctx.resumeEntryLineages?.get(sourceId)
    );
    return forkableHandle(ctx, forkKey);
  });
  const inBody = ctx.loopGroupPath.length > 0;
  for (const { key, sourceId, cursor } of exports) {
    if (!inBody) {
      await ctx.deps.store.upsertWorkflowRunNodeSession({
        workflow_run_id: ctx.workflowRun.id,
        node_id: ctx.stepNamePrefix + key,
        provider: cursor.provider,
        provider_session_id: cursor.sessionId,
      });
    } else if (!scopeNodes.some(n => n.id === sourceId)) {
      // Carried with the owner cursors across iterations and pauses. A source of the
      // enclosing body is forked afresh each iteration, so its export stays in this
      // iteration's handles only.
      ctx.bodySessionCursors?.set(key, cursor);
    }
    ctx.nodeSessionHandles?.set(key, cursor);
  }
  if (dropped.length > 0) {
    getLog().info({ nodeId: node.id, dropped }, 'dag.session_branches_dropped');
  }
  return [...dropped];
}

async function runGroupBody(run: LoopGroupRun): Promise<LoopGroupBodyResult> {
  const { ctx, node, resume, msgContext, progress } = run;
  const { platform, conversationId } = ctx;
  const group = node.loop_group;

  const finalized = await finalizeGroupOnBareApprove(run);
  if (finalized !== undefined) {
    await releasePausedIteration(run);
    return finalized;
  }
  if (resume.isEscalatedWaitResume) {
    const waiting = await resumeTerminalWait(run);
    if (waiting !== undefined) return waiting;
  }
  // A loop resume never walks the iteration it paused in again, so the invocations that
  // iteration left suspended are settled here rather than at dispatch.
  if (resume.isLoopResume) await releasePausedIteration(run);
  const loopPrevOutputs = resume.isLoopResume
    ? restoreLoopPrevOutputs(run)
    : await restoreInterruptedPrev(run);
  const resumedCompletion =
    (await completeEscalatedResume(run, loopPrevOutputs)) ??
    (loopPrevOutputs !== undefined
      ? await completeInterruptedRound(run, loopPrevOutputs)
      : undefined);
  if (resumedCompletion !== undefined) return resumedCompletion;

  const state = initialLoopGroupState(run, loopPrevOutputs);
  const { startIteration, iterationLimit } = resume;
  for (let i = startIteration; i <= iterationLimit; i++) {
    const result = await runLoopGroupIteration(run, state, i);
    if (result !== undefined) return result;
  }

  // Max iterations exceeded. A bare approve past the cap resumes beyond iterationLimit
  // and runs nothing.
  const iterations = Math.max(iterationLimit, startIteration - 1);
  if (group.on_exhausted === 'complete') {
    getLog().info(
      { nodeId: node.id, maxIterations: iterationLimit },
      'loop_group_node.max_iterations_reached_completed'
    );
    return completeLoopGroup(run, state, iterations, iterationLimit);
  }
  const errorMsg = `Loop-group node '${node.id}' exceeded max iterations (${String(iterationLimit)}) ${describeUnmetCompletion(group)}`;
  getLog().warn(
    { nodeId: node.id, maxIterations: iterationLimit, signal: group.until },
    'loop_group_node.max_iterations_reached'
  );
  await safeSendMessage(platform, conversationId, errorMsg, msgContext);
  return {
    state: 'failed',
    output: state.lastOutput,
    error: errorMsg,
    failureKind: 'max_iterations',
    ...progress.usage,
    loopIterations: iterations,
    maxIterations: iterationLimit,
  };
}

/**
 * `$LOOP_PREV` for the round that starts after a failure or kill: the interrupted round
 * when it is done, else the round before it. Undefined for every other shape.
 */
async function restoreInterruptedPrev(
  run: LoopGroupRun
): Promise<Map<string, NodeOutput> | undefined> {
  const round = run.resume.interruptedRound;
  if (round === undefined) return undefined;
  // restorePreviousIteration reads the iteration before `resumeIteration`.
  const resumeIteration = round.done ? round.iteration + 1 : round.iteration;
  return restorePreviousIteration({ ...run, resume: { resumeIteration } });
}

/**
 * The round this group invocation stopped in when the run resumes after it failed or was
 * killed inside the group. Undefined on a fresh run (no unfinished invocations), and when
 * the group never got as far as a body row.
 */
async function readInterruptedIteration(
  ctx: RunLayersContext,
  node: LoopGroupNode,
  bodyNodes: readonly DagNode[],
  stepName: string
): Promise<InterruptedIteration | undefined> {
  const unfinished = ctx.unfinishedInvocations?.get(nodeInvocationKey(stepName, ctx.loopGroupPath));
  if (unfinished?.node.kind !== 'loop_group') return undefined;
  const { lifecycle } = unfinished;
  if (lifecycle.status !== 'failed' && lifecycle.status !== 'started') return undefined;
  const found = await findInterruptedIteration(
    {
      ctx,
      node,
      bodyNodes,
      bodyStepNamePrefix: loopBodyStepNamePrefix(stepName),
    },
    unfinished.invocation.id
  );
  if (found === undefined) return undefined;
  return {
    ...found,
    exhausted: lifecycle.status === 'failed' && lifecycle.failureKind === 'max_iterations',
  };
}
