import { STORED_LOOP_KIND } from '@archon/paths/stored-loop-kind';
import { safeSendMessage } from '../../../platform-messages';
import { finishNodeExecution } from '../../../node-execution';
import { serializeNodeOutput, type NodeExecutionResult } from '../../../node-record-serialization';
import { type NodeExecutionRecord } from '../../../schemas/node-execution';
import { recordNodeState, recordedNodeError } from '../../../node-event-write';
import type { DagNode, LoopNode, NodeOutput } from '../../../schemas';
import { nodeInvocationKey } from '../../../node-record-reader';
import { loopBodyStepNamePrefix } from '../../../graph-plan';
import { type ModelAliasPreset, type TierName } from '../../../model-validation';
import { getLog } from '../../log';
import { beginExecution, type RunLayersContext } from '../../run-context';
import { publishLoopExports, publishLoopSession } from './sessions';
import {
  leftToRecovery,
  type InterruptedIteration,
  type LoopResult,
  type LoopRun,
  type LoopProgress,
} from './loop-state';
import {
  completeEscalatedResume,
  completeInterruptedRound,
  initialLoopState,
  readLoopResume,
  restoreLoopPrevOutputs,
  resumeTerminalWait,
} from './resume';
import { completeLoop, runLoopIteration } from './iteration';
import { findInterruptedIteration, restorePreviousIteration } from './previous-iteration';
import { releasePausedIterationScratch } from '../../node-scratch';
import { exhaustLoop } from './completion';
import { readLoopCheckpoint } from './checkpoint';

/**
 * Execute a `loop:` node — runs a multi-node sub-DAG body repeatedly until its
 * `until_bash` completion check passes or `max_iterations` is reached.
 *
 * Each iteration runs the body's
 * topological layers via {@link runLayers} against a fresh scoped `nodeOutputs` map. The
 * body is a sealed sub-DAG. Every persisted body event — both runLayers' own control
 * events (skip/trigger_rule/when) AND the node executors' lifecycle events
 * (node_started/node_completed/node_failed, and tool/task/hook activity) — is namespaced
 * `{groupId}.{nodeId}` via `stepNamePrefix`, composing across nested loops; body node
 * lifecycle rows also carry the current `iteration` in their `data` (#2090). The in-process
 * emitter payloads stay raw (unprefixed nodeId) so live SSE/CLI consumers are unaffected.
 * `$LOOP_PREV.<id>.output` refs in body prompts resolve against a snapshot of the
 * *previous* iteration's body outputs (empty on iteration 1).
 *
 * `$groupId.output` (visible to the outer DAG) = the final iteration's output, chosen by
 * `loopIterationOutput`.
 *
 * Key behaviors:
 * - Returns NodeExecutionResult (not void) — the outer DAG executor owns run lifecycle
 * - Loop is encapsulated inside this one node; the outer DAG stays acyclic
 * - Usage (cost/tokens) is summed across iterations and returned on the final result,
 *   so the outer `runLayers` aggregates the loop as one node's worth of usage
 */
export async function executeLoopNode(
  ctx: RunLayersContext,
  node: LoopNode,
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
  const progress: LoopProgress = { usage: {}, lastStartedIteration: 0 };
  let result: LoopResult;
  try {
    result = await executeLoopBody(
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
    if (leftToRecovery(error)) throw error;
    const err = error instanceof Error ? error : new Error(String(error));
    getLog().error({ err, nodeId: node.id }, 'loop.execution_failed');
    result = {
      state: 'failed',
      output: '',
      error: err.message,
      failureKind: 'unknown',
      ...progress.usage,
      loopIterations: progress.lastStartedIteration,
    };
    const failed = await recordLoopResult(ctx, execution, result);
    await safeSendMessage(
      ctx.platform,
      ctx.conversationId,
      `Loop node '${node.id}' failed: ${recordedNodeError(failed)}`,
      { workflowId: ctx.workflowRun.id, nodeName: node.id }
    );
    return failed;
  }
  return recordLoopResult(ctx, execution, result);
}

async function recordLoopResult(
  ctx: RunLayersContext,
  execution: NodeExecutionRecord,
  result: LoopResult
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
        ...(result.failureProvider !== undefined
          ? { failureProvider: result.failureProvider }
          : {}),
        ...(result.failureCredential !== undefined
          ? { failureCredential: result.failureCredential }
          : {}),
      };
      break;
    case 'skipped':
      lifecycle = { status: 'skipped', reason: 'trigger_rule', cause: result.cause };
      break;
    case 'running': {
      const suspensionPoint = result.suspensionPoint;
      // A deferred terminal wait leaves the loop running with its usage.
      if (suspensionPoint === undefined) return runningLoopOutput(execution, result);
      lifecycle = { status: 'suspended', point: suspensionPoint };
      break;
    }
    default:
      lifecycle = { status: 'completed' };
  }

  return recordNodeState(
    { store: ctx.deps.store, logDir: ctx.logDir },
    finishNodeExecution(execution, lifecycle, {
      output: loopOutput(result),
      costUsd: result.costUsd,
      costPartial: result.costPartial,
      tokens: result.tokens,
      tokensUnknown: result.tokensUnknown,
      sessionExports: result.sessionExports,
      loopCheckpoint: result.loopCheckpoint,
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

function loopOutput(result: LoopResult): NonNullable<NodeExecutionRecord['output']> {
  return {
    text: result.output,
    ...('structuredOutput' in result ? { structured: result.structuredOutput } : {}),
    ...('declaredOutputPaths' in result ? { declaredOutputPaths: result.declaredOutputPaths } : {}),
  };
}

function runningLoopOutput(
  execution: NodeExecutionRecord,
  result: LoopResult
): NodeExecutionResult {
  return {
    ...serializeNodeOutput(execution),
    ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
    ...(result.costPartial ? { costPartial: true } : {}),
    ...(result.tokens !== undefined ? { tokens: result.tokens } : {}),
    ...(result.tokensUnknown ? { tokensUnknown: true } : {}),
  };
}

function releasePausedIteration({ ctx, node, resume }: LoopRun): Promise<void> {
  return releasePausedIterationScratch(ctx, node, resume.resumeIteration);
}

async function executeLoopBody(
  ctx: RunLayersContext,
  node: LoopNode,
  execution: NodeExecutionRecord,
  progress: LoopProgress,
  workflowProvider: string | undefined,
  workflowModel: string | undefined,
  workflowTier: TierName | undefined,
  workflowPreset: ModelAliasPreset | undefined
): Promise<LoopResult> {
  const { workflowRun } = ctx;
  const bodyNodes = node.loop.nodes;
  const msgContext = { workflowId: workflowRun.id, nodeName: node.id };
  const stepName = ctx.stepNamePrefix + node.id;
  const run: LoopRun = {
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
    resume: readLoopResume(
      ctx,
      node,
      bodyNodes,
      stepName,
      progress,
      await readInterruptedIteration(ctx, node, bodyNodes, stepName)
    ),
  };
  const result = await runLoopBody(run);
  if (result.state !== 'completed') return result;
  await publishLoopSession(run);
  const { dropped, carried } = await publishLoopExports(
    run.ctx,
    run.node,
    run.resume.bodySessionCursors,
    run.execution.invocation.id
  );
  return {
    ...result,
    ...(dropped.length > 0 ? { sessionDroppedBranches: dropped } : {}),
    ...(carried !== undefined ? { sessionExports: carried } : {}),
  };
}

async function runLoopBody(run: LoopRun): Promise<LoopResult> {
  const { ctx, node, resume, progress } = run;

  if (resume.isEscalatedWaitResume) {
    const waiting = await resumeTerminalWait(run);
    if (waiting !== undefined) return waiting;
    // A loop resume never walks the iteration it paused in again, so the invocations that
    // iteration left suspended are settled here rather than at dispatch.
    await releasePausedIteration(run);
  }
  const loopPrevOutputs = resume.isEscalatedWaitResume
    ? restoreLoopPrevOutputs(run)
    : await restoreInterruptedPrev(run);
  const resumedCompletion =
    (await completeEscalatedResume(run, loopPrevOutputs)) ??
    (loopPrevOutputs !== undefined
      ? await completeInterruptedRound(run, loopPrevOutputs)
      : undefined);
  if (resumedCompletion !== undefined) return resumedCompletion;

  const state = initialLoopState(run, loopPrevOutputs);
  for (let i = resume.startIteration; i <= resume.iterationLimit; i++) {
    // Asked between rounds only, so a resumed loop always makes progress.
    if (i > resume.startIteration && (await ctx.operatorPause?.stopsHere())) {
      return {
        state: 'running',
        output: state.lastOutput,
        ...progress.usage,
        loopIterations: i - 1,
        suspensionPoint: 'iteration',
        loopCheckpoint: { nextIteration: i, session: state.lastSequentialSession },
      };
    }
    const result = await runLoopIteration(run, state, i);
    if (result !== undefined) return result;
  }

  const verdict = await exhaustLoop(ctx, node, resume);
  if (verdict.kind === 'complete') {
    return completeLoop(run, state, verdict.iterations, verdict.exhaustedAt);
  }
  return {
    state: 'failed',
    output: state.lastOutput,
    error: verdict.message,
    failureKind: 'max_iterations',
    ...progress.usage,
    loopIterations: verdict.iterations,
    maxIterations: verdict.maxIterations,
  };
}

/**
 * `$LOOP_PREV` for the round that starts after a failure, a kill or an operator's pause: the
 * interrupted round when it is done, else the round before it. Undefined for every other shape.
 */
async function restoreInterruptedPrev(run: LoopRun): Promise<Map<string, NodeOutput> | undefined> {
  const round = run.resume.interruptedRound;
  if (round === undefined) return undefined;
  // restorePreviousIteration reads the iteration before `resumeIteration`.
  const resumeIteration = round.done ? round.iteration + 1 : round.iteration;
  return restorePreviousIteration({ ...run, resume: { resumeIteration } });
}

/**
 * The round this loop invocation stopped in when the run resumes after it failed or was
 * killed inside the loop, or an operator paused it between rounds. Undefined on a fresh run
 * (no unfinished invocations), and when the loop never got as far as a body row.
 */
async function readInterruptedIteration(
  ctx: RunLayersContext,
  node: LoopNode,
  bodyNodes: readonly DagNode[],
  stepName: string
): Promise<InterruptedIteration | undefined> {
  const unfinished = ctx.unfinishedInvocations?.get(nodeInvocationKey(stepName, ctx.loopPath));
  // Only a run from before source capture gets here: any other is refused when its captured
  // workflow does not load.
  if (unfinished?.node.kind === 'loop')
    throw new Error(
      `Loop node '${node.id}' was started by an older version of Archon as a loop over one prompt, whose rounds this version cannot continue. Abandon run ${ctx.workflowRun.id} and start it again.`
    );
  if (unfinished?.node.kind !== STORED_LOOP_KIND) return undefined;
  const { lifecycle } = unfinished;
  const checkpoint = await readLoopCheckpoint(ctx, stepName);
  if (checkpoint === undefined && lifecycle.status !== 'failed' && lifecycle.status !== 'started')
    return undefined;
  const found = await findInterruptedIteration(
    {
      ctx,
      node,
      bodyNodes,
      bodyStepNamePrefix: loopBodyStepNamePrefix(stepName),
    },
    unfinished.invocation.id
  );
  if (checkpoint !== undefined) {
    const { nextIteration, session } = checkpoint;
    if (found?.iteration !== nextIteration - 1) {
      throw new Error(
        `Loop '${node.id}' was paused before iteration ${String(nextIteration)}, but its last recorded iteration is ${String(found?.iteration ?? 0)}`
      );
    }
    return { ...found, checked: true, session };
  }
  if (found === undefined) return undefined;
  return {
    ...found,
    checked: lifecycle.status === 'failed' && lifecycle.failureKind === 'max_iterations',
  };
}
