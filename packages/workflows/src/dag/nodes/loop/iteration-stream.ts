import { attemptSessionRequest, slotWaitRecorder } from '../../ai-turn';
import { createStallMessenger } from '../../../stall-message';
import { serializeNodeOutput, type NodeExecutionResult } from '../../../node-record-serialization';
import { STEP_IDLE_TIMEOUT_MS } from '../../../utils/idle-timeout';
import { substituteWorkflowVariables } from '../../../workflow-variables';
import { writeInvocationListings, type InvocationListings } from '../../../invocation-listings';
import { getWorkflowEventEmitter } from '../../../event-emitter';
import { maskFailureText } from '../../../failure-text';
import { safeSendMessage } from '../../../platform-messages';
import { sumTokenUsage } from '../../usage';
import { nodeTemplateReferences } from '../../references';
import { AttemptCheckout, withNotice } from '../../attempt-checkout';
import { runAttemptsWithRetry, runRetryBoundary, type RetriedAttempts } from '../../retry';
import {
  createAttemptState,
  type AgentAttemptState,
  type AgentPassContext,
} from '../agent/agent-stream';
import { runAgentTurn, type TurnVerdict } from '../agent/agent-reask';
import {
  failLoopNode,
  logIterationEventError,
  loopFailureRecord,
  loopSpend,
  preserveInterruptedLoopUsage,
  type LoopRun,
  type LoopState,
} from './loop-state';
import { NodeEventWriteError } from '../../../node-event-write';

/** The reply an iteration accepted: its raw prose and, with `output_format`, its validated payload. */
export interface IterationReply {
  kind: 'reply';
  /** Raw, for signal detection. */
  fullOutput: string;
  payload: unknown;
  /** The payload's canonical text, which is the iteration's output when `output_format` is declared. */
  structuredText: string | undefined;
  /** The session this iteration reported, for its own `loop_iteration_completed` row. */
  sessionId: string | undefined;
}

export interface IterationFailed {
  kind: 'failed';
  result: NodeExecutionResult;
}

function failed(result: NodeExecutionResult): IterationFailed {
  return { kind: 'failed', result };
}

/**
 * Run one iteration's provider turn, with the iteration's retries.
 *
 * The turn is the agent node's: `runAgentTurn` runs the stream passes, the structured-output
 * reask loop and schema gate, and the cancelled, unsettled and empty checks, and
 * `runAttemptsWithRetry` retries a failed attempt under the node's `retry:` policy. So a loop
 * iteration and an agent node send the same correction prompt and notices and make the same
 * number of attempts for the same stream. Each attempt is a fresh turn: a retry
 * starts from the task, never inside an earlier attempt's correction thread.
 *
 * What is the loop's own: session threading across iterations (every attempt resumes the
 * session the previous iteration ended in, never one a failed attempt reported), completion
 * tags stripped from streamed text, a `loop_iteration_failed` row per attempt that did not
 * finish, and the node's failure record with its `loopIterations`.
 */
export async function runIterationAttempts(
  run: LoopRun,
  state: LoopState,
  i: number,
  iterationStart: number
): Promise<IterationReply | IterationFailed> {
  const { ctx, node } = run;
  const needsFreshSession = node.loop.fresh_context || i === 1;
  const resumeSessionId = needsFreshSession ? undefined : state.sessionId;
  const checkout = await AttemptCheckout.note(ctx, `${run.stepName}-iteration-${String(i)}`);
  let retried: RetriedAttempts<IterationAttempt>;
  try {
    retried = await runAttemptsWithRetry(
      run.retryConfig,
      {
        run: () =>
          runIterationAttempt(run, state, { i, iterationStart, resumeSessionId, checkout }),
        failure: ({ verdict, turn }) =>
          verdict.kind === 'accepted'
            ? undefined
            : { ...verdict.failure, stopReason: turn.stopReason },
      },
      runRetryBoundary({
        node,
        platform: ctx.platform,
        conversationId: ctx.conversationId,
        workflowRun: ctx.workflowRun,
        store: ctx.deps.store,
        stepName: run.stepName,
        iteration: i,
        agent: {
          provider: run.workflowProvider,
          model: state.execution.binding.model?.requested,
          checkout,
        },
      })
    );
  } catch (error) {
    // A retry schedule that could not be written ends the node without a terminal row. The
    // loop's spend so far lives only in its state, so keep it before the error leaves.
    if (error instanceof NodeEventWriteError) await preserveInterruptedLoopUsage(run, state);
    throw error;
  } finally {
    checkout.release();
  }
  if (retried.kind === 'stopped') {
    // A stop during the retry backoff leaves the loop between attempts, as an agent node's
    // retry loop does: its spend is kept as usage and no failure is recorded. The result
    // still carries the execution, which the run's usage total reads.
    await preserveInterruptedLoopUsage(run, state);
    return failed(
      serializeNodeOutput(
        loopFailureRecord(state, `Workflow ${retried.status}`, {
          failureKind: 'cancelled',
          ...loopSpend(state),
          loopIterations: i - 1,
          data: { status: retried.status, iteration: i },
        })
      )
    );
  }
  const { verdict, turn } = retried.result;
  if (verdict.kind === 'accepted') {
    return {
      kind: 'reply',
      fullOutput: turn.outputText,
      payload: verdict.structured?.payload,
      structuredText: verdict.structured?.text,
      sessionId: turn.sessionId,
    };
  }
  const { failure } = verdict;
  // Cancelled mid-stream (not an idle timeout or an end-turn request): stop the node before
  // signal detection, until_bash or the interactive gate run against a truncated iteration.
  if (failure.failureKind === 'cancelled') {
    return failed(await stoppedDuringStream(run, state, i, turn.stopStatus));
  }
  const extras = {
    failureKind: failure.failureKind,
    ...(failure.providerFailure !== undefined ? { providerFailure: failure.providerFailure } : {}),
    ...loopSpend(state),
    loopIterations: i,
    data: { iteration: i },
  };
  // A rejected answer leaves the node's output at the last answer it accepted; its message
  // already names the iteration. A turn that did not finish is recorded with no output.
  return failed(
    verdict.kind === 'rejected'
      ? await failLoopNode(ctx, node.id, state, failure.error, {
          ...extras,
          output: state.lastOutput,
        })
      : await failLoopNode(
          ctx,
          node.id,
          state,
          `Loop iteration ${String(i)} failed: ${failure.error}`,
          extras
        )
  );
}

/** One attempt's verdict, and the turn it ran. */
interface IterationAttempt {
  verdict: TurnVerdict;
  turn: AgentAttemptState;
}

/** One attempt of an iteration: a fresh turn, folded once into the loop's totals. */
async function runIterationAttempt(
  run: LoopRun,
  state: LoopState,
  {
    i,
    iterationStart,
    resumeSessionId,
    checkout,
  }: {
    i: number;
    iterationStart: number;
    resumeSessionId: string | undefined;
    checkout: AttemptCheckout;
  }
): Promise<IterationAttempt> {
  const turn = createAttemptState();
  const listings = await writeInvocationListings(run.ctx, run.node);
  let verdict: TurnVerdict;
  try {
    // Substitution throws on a referenced but empty variable such as $BASE_BRANCH; that
    // fails the iteration like any other attempt failure, before a provider is called.
    const prompt = withNotice(attemptPrompt(run, state, listings), checkout.notice());
    state.providerCalled = true;
    const pc = iterationTurn(run, i, iterationStart, resumeSessionId, checkout);
    verdict = await runAgentTurn(pc, turn, prompt, {
      resumeSessionId,
      forksNamedSource: false,
    });
  } catch (error) {
    verdict = {
      kind: 'failed',
      failure: { failureKind: 'unknown', error: (error as Error).message },
    };
  }
  foldAttempt(run, state, turn);
  // A turn that did not finish leaves a row; a rejected answer is reported by the retry
  // that follows it or by the node's failure.
  if (verdict.kind === 'failed' && verdict.failure.failureKind !== 'cancelled') {
    recordIterationFailed(run, i, verdict.failure.error, Date.now() - iterationStart);
  }
  return { verdict, turn };
}

/**
 * Folds one attempt into the loop's totals, on success and failure alike: a failed attempt
 * still carries the cost the failure record must report. The turn already summed its passes;
 * the loop sums attempts and iterations, because the loop node reports the work of all of them.
 * The turn's session is its thread: a fresh-session reask's throwaway session never is
 * (structuredOutputPass), so adopting it cannot break `fresh_context: false`.
 */
function foldAttempt(run: LoopRun, state: LoopState, turn: AgentAttemptState): void {
  state.costKnown &&= !turn.costReportMissing;
  if (turn.costUsd !== undefined) state.costUsd = (state.costUsd ?? 0) + turn.costUsd;
  state.tokensUnknown ||= turn.tokensUnknown;
  if (state.tokensUnknown) {
    state.tokens = undefined;
  } else if (turn.tokens !== undefined) {
    state.tokens = sumTokenUsage(
      [...(state.tokens !== undefined ? [state.tokens] : []), turn.tokens],
      { nodeId: run.node.id }
    );
  }
  if (turn.numTurns !== undefined) state.numTurns = (state.numTurns ?? 0) + turn.numTurns;
  if (turn.stopReason !== undefined) state.stopReason = turn.stopReason;
  // Unconditional once a result arrived: a result without a resolved model clears the last one.
  if (turn.passSawResult) state.resolvedModel = turn.resolvedModel;
  if (turn.sessionId !== undefined) state.sessionId = turn.sessionId;
  for (const id of turn.backgroundTasksIncomplete) state.backgroundTasksIncomplete.add(id);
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
      data: { iteration: i, error, duration, nodeId: node.id },
    })
    .catch((evtErr: Error) => {
      logIterationEventError(node.id, evtErr, i);
    });
}

async function stoppedDuringStream(
  run: LoopRun,
  state: LoopState,
  i: number,
  stopStatus: string | undefined
): Promise<NodeExecutionResult> {
  const effectiveStatus = stopStatus ?? 'cancelled';
  await safeSendMessage(
    run.ctx.platform,
    run.ctx.conversationId,
    `Loop node '${run.node.id}' stopped during iteration ${String(i)} (${effectiveStatus})`,
    run.msgContext
  );
  return failLoopNode(run.ctx, run.node.id, state, `Workflow ${effectiveStatus}`, {
    failureKind: 'cancelled',
    ...loopSpend(state),
    loopIterations: i,
    data: { status: effectiveStatus, iteration: i },
  });
}

/**
 * The provider turn one iteration attempt runs, through the agent node's stream passes. What
 * is the loop's own: completion tags are stripped from streamed text, a batch platform gets
 * no iteration text, and a stale session that is replaced is announced, since no
 * cold-resume warning follows a loop iteration.
 *
 * An attempt resumes the previous iteration's session as `attemptSessionRequest` asks, so a
 * retry resumes what the first attempt resumed.
 */
function iterationTurn(
  run: LoopRun,
  i: number,
  iterationStart: number,
  resumeSessionId: string | undefined,
  checkout: AttemptCheckout
): AgentPassContext {
  const { ctx, node } = run;
  const abortController = new AbortController();
  return {
    ctx,
    node,
    loopIteration: i,
    stepName: run.stepName,
    provider: run.workflowProvider,
    capabilities: run.capabilities,
    configuredMcpServers: new Set(),
    aiClient: run.aiClient,
    queryOptions: {
      ...run.resolvedOptions,
      env: run.iterationEnv,
      abortSignal: abortController.signal,
      onProcesses: checkout.onProcesses,
      ...attemptSessionRequest(resumeSessionId, 'ordinary'),
    },
    attemptEvents: run.attemptEvents,
    nodeContext: run.msgContext,
    streamingMode: ctx.platform.getStreamingMode() === 'stream' ? 'stream' : 'silent',
    abortController,
    idleTimeoutMs: node.idle_timeout ?? STEP_IDLE_TIMEOUT_MS,
    statusCheckAt: 0,
    activity: run.activity,
    nodeStartTime: iterationStart,
    earlierMiss: checkout.missedFormat,
    staleResumeRetry: true,
    onStaleResume: async () => {
      await safeSendMessage(
        ctx.platform,
        ctx.conversationId,
        `⚠️ Loop \`${node.id}\` iteration ${String(i)}: could not resume the previous iteration's session — continued with a fresh session, so the earlier context was not restored.`,
        run.msgContext
      );
    },
    recordSlotWait: slotWaitRecorder({
      store: ctx.deps.store,
      runId: ctx.workflowRun.id,
      stepName: run.stepName,
      nodeId: node.id,
      iteration: i,
    }),
    stallMessenger: createStallMessenger({
      store: ctx.deps.store,
      logDir: ctx.logDir,
      runId: ctx.workflowRun.id,
      stepName: run.stepName,
      provider: run.workflowProvider,
      iteration: i,
      capabilities: run.capabilities,
      policy: ctx.config.workflows,
    }),
  };
}

/** The prompt one attempt sends: the iteration's template. */
function attemptPrompt(run: LoopRun, state: LoopState, listings: InvocationListings): string {
  const { ctx } = run;
  // Build prompt — substituteWorkflowVariables throws if $BASE_BRANCH referenced but empty
  // $LOOP_PREV_OUTPUT carries the previous iteration's output and is empty on
  // the first iteration (no prior output exists).
  return substituteWorkflowVariables(
    run.promptTemplate,
    ctx.workflowRun.id,
    ctx.workflowRun.user_message,
    ctx.artifactsDir,
    ctx.baseBranch,
    ctx.docsDir,
    state.lastOutput,
    {
      stateDir: ctx.stateDir,
      inputs: ctx.inputs,
      ...listings,
      references: nodeTemplateReferences(run.promptTemplate, ctx),
    }
  );
}
