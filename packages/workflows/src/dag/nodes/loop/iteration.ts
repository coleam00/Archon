import { loopBodyAdmission } from '../../../interaction-admission';
import { loopCompletedNotice } from './completion';
import type { NodeOutput, WaitNode } from '../../../schemas';
import { canSuspend, definedOutputPaths } from '../../../schemas';
import { planGraph } from '../../../graph-plan';
import { getWorkflowEventEmitter } from '../../../event-emitter';
import { aggregateProviderFailure, forwardedFailure, rootFailures } from '../../../executor-shared';
import { maskFailureText } from '../../../failure-text';
import { safeSendMessage } from '../../../platform-messages';
import { getLog } from '../../log';
import { runLayers } from '../../run-layers';
import { sumTokenUsage } from '../../usage';
import type { RunLayersContext } from '../../run-context';
import { planReplay } from '../../replay-plan';
import { bodySessionContext } from './sessions';
import { loopBodyScope, type LoopBodyScope } from '../../loop-scope';
import { readRunStatusAtBoundary, shouldContinueStreamingForStatus } from '../../run-control';
import {
  findLoopTerminalSuspendNode,
  leftToRecovery,
  ownsTerminalWait,
  logLoopIterationEventError,
  loopIterationOutput,
  type LoopResult,
  type LoopRun,
  type LoopState,
} from './loop-state';
import { loopUntilBash } from './until-bash';

/** One iteration's body run: its scoped outputs and the context it ran in. */
interface BodyRun {
  iterCtx: RunLayersContext;
  scopedNodeOutputs: Map<string, NodeOutput>;
  /** The previous iteration's body outputs, as this iteration's $LOOP_PREV.* read them. */
  prevSnapshot: Map<string, NodeOutput> | undefined;
  terminalSuspendNode: WaitNode | undefined;
}

/**
 * Run one loop iteration. Returns the loop's result when the iteration ends the
 * loop — a stop, a body failure, a suspension or completion — and undefined when the
 * loop goes on to the next iteration.
 */
export async function runLoopIteration(
  run: LoopRun,
  state: LoopState,
  i: number
): Promise<LoopResult | undefined> {
  const stopped = await stopBeforeIteration(run, state, i);
  if (stopped !== undefined) return stopped;
  recordIterationStarted(run, i);
  return settleRound(run, i, () => runRound(run, state, i));
}

/**
 * Run `round`, all of iteration `i` or the check a resume still owes it, and record the
 * iteration as failed when that is how it ends: on a failed body node, a check that could
 * not run, or any other error. A cancelled run, a pause and an interruption left to run
 * recovery do not fail the iteration.
 */
export async function settleRound<R extends LoopResult | undefined | boolean>(
  run: LoopRun,
  i: number,
  round: () => Promise<R>
): Promise<R> {
  const startedAt = Date.now();
  try {
    const result = await round();
    if (
      typeof result === 'object' &&
      result.state === 'failed' &&
      result.failureKind !== 'cancelled'
    )
      recordIterationFailed(run, i, result.error, Date.now() - startedAt);
    return result;
  } catch (error) {
    if (!leftToRecovery(error)) {
      const reason = error instanceof Error ? error.message : String(error);
      recordIterationFailed(run, i, reason, Date.now() - startedAt);
    }
    throw error;
  }
}

async function runRound(
  run: LoopRun,
  state: LoopState,
  i: number
): Promise<LoopResult | undefined> {
  const { ctx, node } = run;
  const iterationStart = Date.now();
  const body = bodyIteration(run, state, i);
  await runLayers(body.iterCtx);
  addIterationUsage(run, body.iterCtx, i);

  // A body wait/cancel node may have paused or cancelled the run mid-iteration.
  // `paused` is tolerated (a sibling wait in the same iteration layer) — the
  // same tolerance as between iterations — but a terminal/cancelled state
  // means the loop must stop now, skipping snapshot/completion handling for this
  // iteration. Re-check before proceeding.
  const postBodyStatus = await readRunStatusAtBoundary(ctx.deps.store, ctx.workflowRun.id, node.id);
  // null (run row gone / deleted) is a stop condition too — treat it as 'deleted'.
  if (!shouldContinueStreamingForStatus(postBodyStatus)) {
    const effectiveStatus = postBodyStatus ?? 'deleted';
    getLog().info(
      { workflowRunId: ctx.workflowRun.id, nodeId: node.id, iteration: i, status: effectiveStatus },
      'loop.post_body_stop'
    );
    return {
      state: 'failed',
      output: state.lastOutput,
      error: `Workflow ${effectiveStatus}`,
      failureKind: 'cancelled',
      ...run.progress.usage,
      loopIterations: run.progress.lastStartedIteration,
    };
  }
  // Carry the body's final sequential session into the next iteration (unless
  // fresh_context forces a reset, handled by seeding undefined). Taken
  // before handling the terminal wait below: its pause persists this
  // cursor, and a cursor from before the paused iteration would resume without
  // that iteration's turns (#3532).
  state.lastSequentialSession = body.iterCtx.lastSequentialSession?.cursor;

  const halted =
    (await failedBody(run, state, i, body)) ??
    (await suspendedBody(run, state, i, body, postBodyStatus));
  if (halted !== undefined) return halted;

  const origin = ctx.interactionAdmission?.failure();
  if (origin !== undefined && canSuspend(node)) {
    return {
      state: 'skipped',
      output: '',
      cause: { kind: 'upstream_failed', origin },
      ...run.progress.usage,
      loopIterations: i,
    };
  }

  // Carry prior-iteration snapshot forward for $LOOP_PREV.* on the next iteration.
  state.loopPrevOutputs = new Map(body.scopedNodeOutputs);
  const prevIterationOutput = acceptIterationOutput(run, state, body);

  const completionDetected = await iterationUntilBash(run, i, { body, prevIterationOutput });
  if (typeof completionDetected !== 'boolean') return completionDetected.failed;

  const duration = Date.now() - iterationStart;
  recordIterationCompleted(run, i, duration, completionDetected);

  return completionDetected ? completeLoop(run, state, i) : undefined;
}

/**
 * Fail the loop when the run stopped before iteration `i`, after telling the operator. It ends
 * with the last iteration's output, as a stop after the body does. `paused` is tolerated for
 * the same reason as the streaming check: a sibling wait node in the same topological layer may
 * pause the run while this loop is between iterations, and the loop continues its own
 * iterations regardless of unrelated pauses elsewhere in the DAG. A missing run row reads as
 * `deleted`.
 */
async function stopBeforeIteration(
  run: LoopRun,
  state: LoopState,
  i: number
): Promise<LoopResult | undefined> {
  const { ctx, node } = run;
  const runStatus = await readRunStatusAtBoundary(ctx.deps.store, ctx.workflowRun.id, node.id);
  if (shouldContinueStreamingForStatus(runStatus)) return undefined;
  const effectiveStatus = runStatus ?? 'deleted';
  getLog().info(
    { workflowRunId: ctx.workflowRun.id, nodeId: node.id, iteration: i, status: effectiveStatus },
    'loop.stop_detected'
  );
  await safeSendMessage(
    ctx.platform,
    ctx.conversationId,
    `Loop node '${node.id}' stopped at iteration ${String(i)} (${effectiveStatus})`,
    run.msgContext
  );
  return {
    state: 'failed',
    output: state.lastOutput,
    error: `Workflow ${effectiveStatus}`,
    failureKind: 'cancelled',
    ...run.progress.usage,
    loopIterations: run.progress.lastStartedIteration,
  };
}

function recordIterationStarted(run: LoopRun, i: number): void {
  run.progress.lastStartedIteration = i;
  const { ctx, node } = run;
  const maxIterations = run.resume.iterationLimit;
  getWorkflowEventEmitter().emit({
    type: 'loop_iteration_started',
    runId: ctx.workflowRun.id,
    nodeId: node.id,
    iteration: i,
    maxIterations,
  });
  ctx.deps.store
    .createWorkflowEvent({
      workflow_run_id: ctx.workflowRun.id,
      event_type: 'loop_iteration_started',
      step_name: run.stepName,
      data: { iteration: i, maxIterations, nodeId: node.id },
    })
    .catch((err: Error) => {
      logLoopIterationEventError(node.id, err, i);
    });
}

/**
 * The body's run context for one iteration. Body layering is recomputed per iteration
 * from the (possibly $LOOP_PREV-substituted) body nodes — runLayers walks ctx.layers, so
 * the layers must reference the substituted nodes for $LOOP_PREV resolution to take
 * effect. depends_on shape is static, so the layering is stable; only the prompt text
 * changes per iteration.
 */
function bodyIteration(run: LoopRun, state: LoopState, i: number): BodyRun {
  const { ctx, node, bodyNodes, resume } = run;
  // This iteration's $LOOP_PREV.* outputs, which every body node resolves through
  // iterCtx.loopBodyScopes. On iteration 1 loopPrevOutputs is empty → $LOOP_PREV refs
  // resolve to ''.
  const prevSnapshot = state.loopPrevOutputs ?? new Map<string, NodeOutput>();
  const iterScope = loopBodyScope(bodyNodes, prevSnapshot, ctx.artifactsDir);
  const iterBodyLayers = planGraph(bodyNodes).layers;

  // Fresh scoped output map per iteration. Seed it read-only with the outer DAG's
  // upstream outputs so body nodes can reference outer context via $nodeId.output if
  // needed (the body is sealed against depends_on, but prompt refs remain valid).
  const scopedNodeOutputs = new Map<string, NodeOutput>(ctx.nodeOutputs);

  const terminalSuspendNode = findLoopTerminalSuspendNode(bodyNodes);
  const iterCtx: RunLayersContext = {
    providerLimitDeadline: ctx.providerLimitDeadline,
    toolAttention: ctx.toolAttention,
    ending: ctx.ending,
    containerPause: ctx.containerPause,
    unfinishedInvocations: ctx.unfinishedInvocations,
    deps: ctx.deps,
    platform: ctx.platform,
    conversationId: ctx.conversationId,
    cwd: ctx.cwd,
    checkoutHold: ctx.checkoutHold,
    besideOthers: ctx.besideOthers,
    // Forwarded for completeness — a `workflow:` node inside a loop body is
    // rejected at load time, so this closure is never actually invoked here.
    runChildWorkflow: ctx.runChildWorkflow,
    workflowRun: ctx.workflowRun,
    inputs: ctx.inputs,
    workflowName: node.id,
    // A body node's commands and scripts come from the same frozen source as the
    // enclosing run's — the loop is part of one workflow, not a separate one. The
    // enclosing context already normalized these at the DAG boundary.
    workflowSourceRoots: ctx.workflowSourceRoots,
    config: ctx.config,
    workflowProvider: run.workflowProvider,
    // The loop's own resolved provider and model become the body's defaults, the
    // pair the schema documents. `workflowModel` already carries the loop's model
    // when it declared one and the enclosing workflow's otherwise, so body AI nodes
    // resolve aliases and defaults the same way top-level nodes do, and a per-node
    // `model:` in the body still wins over both.
    workflowModel: run.workflowModel,
    // The tier and preset travel WITH the model. A tier ref resolves to a provider,
    // a model and an effort as one unit; forwarding the model while leaving the
    // enclosing tier and preset in place would run the loop's model, attribute it to
    // the workflow's tier, and apply the workflow preset's effort to it.
    workflowLevelOptions: { ...ctx.workflowLevelOptions, workflowTier: run.workflowTier },
    mutatesCheckout: ctx.mutatesCheckout,
    workflowPack: ctx.workflowPack,
    aiProfile: ctx.aiProfile,
    workflowPreset: run.workflowPreset,
    artifactsDir: ctx.artifactsDir,
    stateDir: ctx.stateDir,
    logDir: ctx.logDir,
    baseBranch: ctx.baseBranch,
    docsDir: ctx.docsDir,
    // Body nodes inherit the loop's execution context so bash/script/AI inside
    // a loop body exec in the same place (host, or the container in Phase B)
    // — without this a loop body would be a host-escape hole.
    execContext: ctx.execContext,
    // persist_session is not wired for loop bodies: pass undefined/false so body nodes
    // don't use the thread scope, and get no scope-artifact mirroring either.
    persistScope: undefined,
    workflowPersistSessions: false,
    scopeArtifactsDir: undefined,
    // `context: same` body nodes continue the item's session in their first round and
    // write their newest round's session back, so the item scope does reach the body.
    itemScope: ctx.itemScope,
    layers: iterBodyLayers,
    interactionAdmission: loopBodyAdmission(ctx.interactionAdmission),
    nodeOutputs: scopedNodeOutputs,
    replayPlan: planReplay(iterBodyLayers),
    priorCompletedNodes: undefined, // body re-runs in full each iteration (v1)
    claimedWorkPausePolicy: ctx.claimedWorkPausePolicy,
    // Thread the loop-level session cursor: fresh_context (or the loop's true first
    // iteration) starts fresh; otherwise carry the prior iteration's last sequential
    // session forward so a body AI node resumes the prior iteration's conversation.
    // Check the literal i === 1 (not startIteration): on a wait resume the first
    // processed iteration must continue the restored pre-pause session.
    ...bodySessionContext(ctx, node, resume),
    lastSequentialSession:
      node.loop.fresh_context || i === 1 || state.lastSequentialSession === undefined
        ? undefined
        : { cursor: state.lastSequentialSession, producer: undefined },
    getReportedBoundaryErrors: ctx.getReportedBoundaryErrors,
    warnedProviderConflicts: ctx.warnedProviderConflicts,
    totalCostUsd: undefined,
    totalTokens: undefined,
    totalTokensUnknown: false,
    stepNamePrefix: run.bodyStepNamePrefix,
    loopPath: [...ctx.loopPath, { groupId: node.id, iteration: i }],
    fanOutPath: ctx.fanOutPath,
    loopPrevOutputs: prevSnapshot,
    loopBodyScopes: [...ctx.loopBodyScopes, iterScope],
  };
  return { iterCtx, scopedNodeOutputs, prevSnapshot, terminalSuspendNode };
}

/** Accumulate usage across iterations (charged on the failure paths too). */
function addIterationUsage(run: LoopRun, iterCtx: RunLayersContext, i: number): void {
  const { usage } = run.progress;
  if (iterCtx.totalCostUsd !== undefined) {
    usage.costUsd = (usage.costUsd ?? 0) + iterCtx.totalCostUsd;
  }
  usage.costPartial ||= iterCtx.totalCostPartial;
  usage.tokensUnknown ||= iterCtx.totalTokensUnknown;
  if (usage.tokensUnknown) {
    usage.tokens = undefined;
  } else if (iterCtx.totalTokens !== undefined) {
    usage.tokens = sumTokenUsage(
      [...(usage.tokens !== undefined ? [usage.tokens] : []), iterCtx.totalTokens],
      { nodeId: run.node.id, iteration: i }
    );
  }
}

/**
 * A failed body node fails the loop immediately — mirrors the top-level DAG
 * (any failed node fails the run). Silently re-running the body would burn AI cost every remaining
 * iteration and bury the root cause under a generic max-iterations error.
 */
async function failedBody(
  run: LoopRun,
  state: LoopState,
  i: number,
  body: BodyRun
): Promise<LoopResult | undefined> {
  const { ctx, node } = run;
  const failedBodyOutputs = run.bodyNodes.flatMap(n => {
    const o = body.scopedNodeOutputs.get(n.id);
    return o?.state === 'failed' ? [{ id: n.id, output: o }] : [];
  });
  if (failedBodyOutputs.length === 0) return undefined;
  const failedBodyNodes = failedBodyOutputs.map(({ id, output }) => `'${id}': ${output.error}`);
  const forwarded = aggregateProviderFailure(
    rootFailures(run.bodyNodes, body.scopedNodeOutputs).map(({ output }) =>
      forwardedFailure(output)
    ),
    Date.now(),
    ctx.providerLimitDeadline
  );
  const errorMsg = `Loop node '${node.id}' failed at iteration ${String(i)}: ${failedBodyNodes.join('; ')}`;
  getLog().warn(
    { nodeId: node.id, iteration: i, failedCount: failedBodyNodes.length },
    'loop.body_node_failed'
  );
  await safeSendMessage(ctx.platform, ctx.conversationId, errorMsg, run.msgContext);
  return {
    state: 'failed',
    output: state.lastOutput,
    error: errorMsg,
    failureKind: 'child_failed',
    ...forwarded,
    ...run.progress.usage,
    loopIterations: i,
  };
}

/** A paused run whose body stopped in this iteration leaves the loop running. */
async function suspendedBody(
  run: LoopRun,
  state: LoopState,
  i: number,
  body: BodyRun,
  postBodyStatus: string | null
): Promise<LoopResult | undefined> {
  const staged =
    run.ctx.containerPause?.publish !== undefined &&
    run.ctx.claimedWorkPausePolicy !== 'finish_through_parent_pause';
  const running: LoopResult = {
    state: 'running',
    output: state.lastOutput,
    ...run.progress.usage,
    loopIterations: i,
  };
  if (staged) return { ...running, ...(await ownedSuspension(run, i, body.terminalSuspendNode)) };
  if (postBodyStatus !== 'paused') return undefined;
  const { terminalSuspendNode, scopedNodeOutputs } = body;
  if (terminalSuspendNode) {
    const suspendOutput = scopedNodeOutputs.get(terminalSuspendNode.id);
    // Still running means the terminal wait either suspended this loop or was
    // deferred behind a sibling that holds the paused slot. Either way the iteration
    // stops here; only a suspension this loop owns is marked as one.
    if (suspendOutput === undefined || suspendOutput.state === 'running')
      return { ...running, ...(await ownedSuspension(run, i, terminalSuspendNode)) };
  }
  if (run.bodyNodes.some(n => canSuspend(n) && scopedNodeOutputs.get(n.id)?.state === 'running')) {
    return running;
  }
  return undefined;
}

/** The suspension point this loop owns, when its terminal wait is the pause that stopped it. */
async function ownedSuspension(
  run: LoopRun,
  i: number,
  terminal: WaitNode | undefined
): Promise<{ suspensionPoint?: 'wait' }> {
  if (terminal === undefined) return {};
  return (await ownsTerminalWait(run, i, terminal.id)) ? { suspensionPoint: 'wait' } : {};
}

/**
 * Make this iteration's output the loop's last output. Returns the previous iteration's
 * output, which the until_bash env exposes as LOOP_PREV_OUTPUT (empty on the first
 * iteration).
 */
function acceptIterationOutput(run: LoopRun, state: LoopState, body: BodyRun): string {
  // DELIBERATELY NOT `returns:`-aware (#2470): a loop's per-iteration output is
  // the iteration's own result, not a caller contract — `returns:` selects a WORKFLOW's
  // result and only rebinds a child run's terminal output (see executeDagWorkflow). Leave
  // this positional scan as-is; do not "fix" the inconsistency.
  const iterationResult = loopIterationOutput(run.bodyNodes, body.scopedNodeOutputs);
  const prevIterationOutput = state.lastOutput;
  Object.assign(state, outputOf(iterationResult));
  return prevIterationOutput;
}

/** What an iteration's output node left; its structured payload rides along AS-IS (#2637). */
export function outputOf(
  result: NodeOutput | undefined
): Pick<LoopState, 'lastOutput' | 'lastStructuredOutput'> {
  return {
    lastOutput: result?.output ?? '',
    lastStructuredOutput:
      result !== undefined && 'structuredOutput' in result ? result.structuredOutput : undefined,
  };
}

/** Whether iteration `i` completed the loop; a cancelled until_bash fails it. */
function iterationUntilBash(
  run: LoopRun,
  i: number,
  iteration: { body: BodyRun; prevIterationOutput: string }
): Promise<boolean | { failed: LoopResult }> {
  const { ctx } = run;
  // Resolve this loop's own cross-iteration refs against the snapshot captured
  // before its body ran. `loopPrevOutputs` now contains the CURRENT iteration, so
  // using it here would collapse `$LOOP_PREV` into `$node.output` semantics. Only
  // direct body ids belong to this scope; refs owned by an enclosing loop resolve
  // through that loop's scope ahead of this one, and descendant ids are not
  // present in this loop's per-iteration output map.
  const ownScope: LoopBodyScope = {
    loopPrevOutputs: iteration.body.prevSnapshot,
    outputFileDir: ctx.artifactsDir,
    knownBodyIds: run.directBodyIds,
    directBodyIds: run.directBodyIds,
  };
  return loopUntilBash(run, i, {
    references: {
      nodeOutputs: iteration.body.scopedNodeOutputs,
      loopBodyScopes: [...ctx.loopBodyScopes, ownScope],
    },
    loopPrevOutput: iteration.prevIterationOutput,
  });
}

function recordIterationCompleted(
  run: LoopRun,
  i: number,
  duration: number,
  completionDetected: boolean
): void {
  const { ctx, node } = run;
  getWorkflowEventEmitter().emit({
    type: 'loop_iteration_completed',
    runId: ctx.workflowRun.id,
    nodeId: node.id,
    iteration: i,
    duration,
    completionDetected,
  });
  ctx.deps.store
    .createWorkflowEvent({
      workflow_run_id: ctx.workflowRun.id,
      event_type: 'loop_iteration_completed',
      step_name: run.stepName,
      data: { iteration: i, duration_ms: duration, completionDetected, nodeId: node.id },
    })
    .catch((err: Error) => {
      logLoopIterationEventError(node.id, err, i);
    });
}

function recordIterationFailed(run: LoopRun, i: number, reason: string, duration: number): void {
  const { ctx, node } = run;
  // An iteration has no node record of its own to mask it.
  const error = maskFailureText(reason);
  getWorkflowEventEmitter().emit({
    type: 'loop_iteration_failed',
    runId: ctx.workflowRun.id,
    nodeId: node.id,
    iteration: i,
    error,
  });
  ctx.deps.store
    .createWorkflowEvent({
      workflow_run_id: ctx.workflowRun.id,
      event_type: 'loop_iteration_failed',
      step_name: run.stepName,
      data: { iteration: i, error, duration_ms: duration, nodeId: node.id },
    })
    .catch((err: Error) => {
      logLoopIterationEventError(node.id, err, i);
    });
}

/**
 * Complete the loop with its last iteration's output, run now or restored by a resume.
 * `exhaustedAt` is the iteration limit when the loop ran out under `on_exhausted: complete`.
 */
export async function completeLoop(
  run: LoopRun,
  last: Pick<LoopState, 'lastOutput' | 'lastStructuredOutput'>,
  i: number,
  exhaustedAt?: number
): Promise<LoopResult> {
  const declaredOutputPaths = definedOutputPaths(run.node);
  await safeSendMessage(
    run.ctx.platform,
    run.ctx.conversationId,
    loopCompletedNotice(run.node, i, exhaustedAt),
    run.msgContext
  );
  return {
    state: 'completed',
    output: last.lastOutput,
    ...run.progress.usage,
    loopIterations: i,
    ...(exhaustedAt !== undefined ? { maxIterations: exhaustedAt } : {}),
    // The final iteration's output payload and its node's contract, so downstream
    // `$loop.output.field` resolves as it does on that node (#2637).
    ...(last.lastStructuredOutput !== undefined
      ? { structuredOutput: last.lastStructuredOutput }
      : {}),
    ...(declaredOutputPaths !== undefined ? { declaredOutputPaths } : {}),
  };
}
