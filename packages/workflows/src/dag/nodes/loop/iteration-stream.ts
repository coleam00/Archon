import {
  structuredOutputCorrectionBlock,
  structuredOutputMaxReasks,
  structuredOutputPass,
  type StructuredOutputPass,
  type TurnCutOff,
  NodeFailure,
  slotWaitRecorder,
} from '../../ai-turn';
import type { ProviderFailure } from '@archon/provider-contract';
import { createStallMessenger } from '../../../stall-message';
import { serializeNodeOutput, type NodeExecutionResult } from '../../../node-record-serialization';
import type { NodeFailureKind } from '../../../schemas/node-execution';
import { STEP_IDLE_TIMEOUT_MS } from '../../../utils/idle-timeout';
import { substituteWorkflowVariables } from '../../../workflow-variables';
import { writeInvocationListings, type InvocationListings } from '../../../invocation-listings';
import { stripCompletionTags } from '../../../executor-shared';
import { safeSendMessage } from '../../../platform-messages';
import { getLog } from '../../log';
import { sumTokenUsage } from '../../usage';
import { resolveRunInputs, nodeTemplateReferences } from '../../references';
import { readRunStatusAtBoundary, shouldContinueStreamingForStatus } from '../../run-control';
import {
  createAttemptState,
  runStreamPass,
  type AgentAttemptState,
  type AgentPassContext,
} from '../agent/agent-stream';
import {
  loopFailureRecord,
  loopSpend,
  preserveInterruptedLoopUsage,
  type LoopRun,
  type LoopState,
} from './loop-state';
import {
  failed,
  failedStream,
  gateStructuredAttempt,
  recordIterationFailed,
  retryOrFail,
} from './iteration-outcome';

/** The reply an iteration accepted: its raw prose and, with `output_format`, its validated payload. */
export interface IterationReply {
  kind: 'reply';
  /** Raw, for signal detection. */
  fullOutput: string;
  payload: unknown;
  /** The session this iteration reported, for its own `loop_iteration_completed` row. */
  sessionId: string | undefined;
}

export interface IterationFailed {
  kind: 'failed';
  result: NodeExecutionResult;
}

export type AttemptVerdict = { kind: 'retry' } | IterationFailed;

/** A failure the iteration's transient retry may absorb (#2706). */
export interface IterationFailure {
  failureKind: NodeFailureKind;
  error: string;
  providerFailure?: ProviderFailure;
}

/** The iteration's transient-retry position, shared by every attempt of one iteration. */
export interface IterationRetry {
  attempt: number;
  sawRateLimit: boolean;
}

/** The structured-output re-ask an attempt runs as: 0 is the iteration's own prompt. */
export interface Reask {
  attempt: number;
  errors: string[];
}

/** What one stream pass of an iteration produced, read by the iteration's outcome checks. */
export interface StreamedAttempt {
  kind: 'streamed';
  fullOutput: string;
  /** What cut this attempt's stream off before it settled, if anything did. */
  cutOff: TurnCutOff | undefined;
  /** Whether this attempt's stream ended on the provider's `settled`. */
  settled: boolean;
  sawResult: boolean;
  awaitingSettlement: boolean;
  /** Raw structured payload seen on this attempt, before validation. */
  structured: unknown;
  /** The run status that stopped the stream mid-turn, for the failure message. */
  stopStatus: string | undefined;
  /** The stream was aborted: a stopped run, an idle timeout or an operator cutoff. */
  aborted: boolean;
  /** Background tasks still live when the stream ended. */
  liveSubtaskIds: string[];
}

/**
 * Stream one iteration's AI response.
 *
 * ── Structured-output attempts (#2563) ──────────────────────────────────
 * When the node declares `output_format`, an iteration is one or more STREAM
 * ATTEMPTS: the payload is validated against the schema, and on a provider that
 * declares `structuredOutputCorrection` a miss is re-asked with the schema errors,
 * up to STRUCTURED_OUTPUT_MAX_REASKS ('fresh-session': Pi re-runs the
 * iteration's prompt in a throwaway session; 'same-session': Codex continues the
 * iteration's thread with only the errors). A correction stays inside the
 * iteration and never counts as one. This mirrors executeAgentNode's contract
 * exactly, deliberately — a loop should not be the one node type where a
 * structured miss behaves differently. Exhaustion FAILS the node; it is never
 * treated as "not complete yet", which would be the silent degradation the
 * engine refuses everywhere else.
 *
 * Without `output_format` there is exactly one attempt.
 *
 * Per-attempt transient retry for AI-loop iterations (#2706): a plain AI node's
 * failure goes through runNodeRetryLoop; an iteration used to die on its first
 * TRANSIENT error (rate limit, silent stream death) and fail the whole node. Same
 * classification and delay policy, same widened rate-limit budget.
 */
export async function runIterationAttempts(
  run: LoopRun,
  state: LoopState,
  i: number,
  iterationStart: number
): Promise<IterationReply | IterationFailed> {
  const { ctx } = run;
  // Session threading: every attempt of this iteration resumes the session the previous
  // iteration ended in, never one a failed attempt reported.
  const needsFreshSession = run.node.loop.fresh_context || i === 1;
  const resumeSessionId = needsFreshSession ? undefined : state.sessionId;
  const retry: IterationRetry = { attempt: 0, sawRateLimit: false };
  // A same-session correction outlives a transient retry: the retry resends the
  // correction into the thread that holds the iteration's work, not the task again.
  const correction = newCorrection();
  for (; ; retry.attempt++) {
    if (retry.attempt > 0) {
      const status = await readRunStatusAtBoundary(ctx.deps.store, ctx.workflowRun.id, run.node.id);
      if (!shouldContinueStreamingForStatus(status)) {
        // A stop during the retry backoff leaves the loop between attempts, as an agent
        // node's retry loop does: its spend is kept as usage and no failure is recorded.
        // The result still carries the execution, which the run's usage total reads.
        await preserveInterruptedLoopUsage(run, state);
        return failed(
          serializeNodeOutput(
            loopFailureRecord(state, `Workflow ${status ?? 'deleted'}`, {
              failureKind: 'cancelled',
              ...loopSpend(state),
              loopIterations: i - 1,
              data: { status: status ?? 'deleted', iteration: i },
            })
          )
        );
      }
    }
    const outcome = await runReaskAttempts(run, state, i, iterationStart, {
      resumeSessionId,
      retry,
      correction,
    });
    if (outcome.kind !== 'retry') return outcome;
  }
}

async function runReaskAttempts(
  run: LoopRun,
  state: LoopState,
  i: number,
  iterationStart: number,
  iteration: {
    resumeSessionId: string | undefined;
    retry: IterationRetry;
    correction: Correction;
  }
): Promise<IterationReply | AttemptVerdict> {
  const { retry } = iteration;
  const sameSession = run.capabilities.structuredOutputCorrection === 'same-session';
  // A failed attempt's session is not the one the iteration completed in. A reask
  // keeps the session the iteration's own prompt reported. A transient retry starts
  // over from the task, except in a same-session correction, which it continues.
  const { thread, reask } = sameSession ? iteration.correction : newCorrection();
  const wantsStructured = run.resolvedOptions?.outputFormat !== undefined;
  const maxReasks = structuredOutputMaxReasks(run.capabilities, wantsStructured);
  const reply = (attempt: StreamedAttempt, payload: unknown): IterationReply => ({
    kind: 'reply',
    fullOutput: attempt.fullOutput,
    payload,
    sessionId: thread.sessionId,
  });

  // One iteration attempt's message count spans its reasks; a transient retry is a new attempt.
  const pc = iterationTurn(run, i, iterationStart);

  while (true) {
    const listings = await writeInvocationListings(run.ctx);
    const attempt = await streamIterationAttempt(run, state, i, iterationStart, listings, {
      pc,
      reask,
      thread,
      retry,
      resumeSessionId: iteration.resumeSessionId,
    });
    if (attempt.kind !== 'streamed') return attempt;
    const streamFailure = await failedStream(run, state, i, attempt, {
      wantsStructured,
      iterationStart,
      retry,
    });
    if (streamFailure !== undefined) return streamFailure;

    // ── Structured-output gate for this attempt ───────────────────────────
    // No `output_format` declared: one attempt, nothing to validate.
    if (!wantsStructured) return reply(attempt, undefined);
    // A same-session correction needs the iteration's thread; without one, the miss fails.
    const verdict = await gateStructuredAttempt(
      run,
      state,
      i,
      attempt,
      reask,
      { maxReasks, hasSessionToCorrect: !sameSession || thread.sessionId !== undefined },
      retry
    );
    if (verdict.kind === 'accepted') return reply(attempt, verdict.payload);
    if (verdict.kind === 'failed' || verdict.kind === 'retry') return verdict;
    reask.attempt++;
    reask.errors = verdict.errors;
  }
}

/** Where an iteration's structured-output correction stands: its thread and its reask count. */
interface Correction {
  thread: { sessionId: string | undefined };
  reask: Reask;
}

function newCorrection(): Correction {
  return { thread: { sessionId: undefined }, reask: { attempt: 0, errors: [] } };
}

/**
 * The provider turn one iteration attempt runs, through the agent node's stream passes. What
 * is the loop's own: completion tags are stripped from streamed text, a batch platform gets
 * no iteration text, and a stale session that is replaced is announced, since no
 * cold-resume warning follows a loop iteration.
 */
function iterationTurn(run: LoopRun, i: number, iterationStart: number): AgentPassContext {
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
    },
    attemptEvents: run.attemptEvents,
    nodeContext: run.msgContext,
    streamingMode: ctx.platform.getStreamingMode() === 'stream' ? 'stream' : 'silent',
    presentText: text => stripCompletionTags(text, node.loop.until),
    abortController,
    idleTimeoutMs: node.idle_timeout ?? STEP_IDLE_TIMEOUT_MS,
    statusCheckAt: 0,
    activity: run.activity,
    nodeStartTime: iterationStart,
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

interface AttemptPosition {
  pc: AgentPassContext;
  reask: Reask;
  thread: { sessionId: string | undefined };
  retry: IterationRetry;
  resumeSessionId: string | undefined;
}

async function streamIterationAttempt(
  run: LoopRun,
  state: LoopState,
  i: number,
  iterationStart: number,
  listings: InvocationListings,
  position: AttemptPosition
): Promise<StreamedAttempt | AttemptVerdict> {
  const { node } = run;
  const { pc } = position;
  // A same-session correction continues the thread this iteration wrote seconds ago; any
  // other reask runs in a throwaway session (structuredOutputPass).
  const pass = structuredOutputPass(
    position.reask.attempt,
    position.resumeSessionId,
    false,
    run.capabilities.structuredOutputCorrection === 'same-session'
      ? position.thread.sessionId
      : undefined
  );
  const turn = createAttemptState();
  try {
    const prompt = attemptPrompt(run, state, i, listings, position.reask);
    state.providerCalled = true;
    await runStreamPass(pc, turn, prompt, pass);
    foldTurn(run, state, turn, pass, position.thread);
    for (const id of turn.backgroundTasksIncomplete) state.backgroundTasksIncomplete.add(id);
  } catch (error) {
    foldTurn(run, state, turn, pass, position.thread);
    const err = error as Error;
    getLog().error({ err, nodeId: node.id, iteration: i }, 'loop_node.iteration_failed');
    recordIterationFailed(run, i, err.message, Date.now() - iterationStart);
    return await retryOrFail(
      run,
      state,
      i,
      {
        failureKind: err instanceof NodeFailure ? err.kind : 'unknown',
        error: err.message,
        ...(err instanceof NodeFailure && err.providerFailure !== undefined
          ? { providerFailure: err.providerFailure }
          : {}),
      },
      position.retry
    );
  }
  return {
    kind: 'streamed',
    fullOutput: turn.outputText,
    cutOff: turn.cutOff,
    settled: turn.settled,
    sawResult: turn.passSawResult,
    awaitingSettlement: turn.awaitingSettlement,
    structured: turn.structuredOutput,
    stopStatus: turn.stopStatus,
    aborted: pc.abortController.signal.aborted,
    liveSubtaskIds: turn.backgroundTasksIncomplete,
  };
}

/**
 * Folds one pass into the loop's totals, on success and failure alike: a failed result still
 * carries the cost the failure record must report. Turns are summed across passes and
 * iterations, because the loop node reports the work of all of them.
 *
 * Only a threading pass moves the session: a fresh-session reask's throwaway session is not
 * the thread (structuredOutputPass), and adopting it would break `fresh_context: false`.
 */
function foldTurn(
  run: LoopRun,
  state: LoopState,
  turn: AgentAttemptState,
  pass: StructuredOutputPass,
  thread: { sessionId: string | undefined }
): void {
  state.costKnown &&= turn.passSawResult && !turn.costReportMissing;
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
  if (!turn.passSawResult) return;
  // Unconditional once a result arrived: a result without a resolved model clears the last one.
  state.resolvedModel = turn.resolvedModel;
  if (pass.threadsSession) {
    state.sessionId = turn.sessionId;
    thread.sessionId = turn.sessionId;
  }
}

/** The prompt one attempt sends: the iteration's template, plus the schema errors on a reask. */
function attemptPrompt(
  run: LoopRun,
  state: LoopState,
  i: number,
  listings: InvocationListings,
  reask: Reask
): string {
  const { ctx } = run;
  // Build prompt — substituteWorkflowVariables throws if $BASE_BRANCH referenced but empty
  // Pass loopUserInput on the first resumed iteration; '' on all others (non-interactive
  // or subsequent iterations) so $LOOP_USER_INPUT substitutes to empty string explicitly.
  // $LOOP_PREV_OUTPUT carries the previous iteration's cleaned output and is empty on
  // the first iteration (no prior output exists).
  const { prompt: basePrompt } = substituteWorkflowVariables(
    run.promptTemplate,
    ctx.workflowRun.id,
    ctx.workflowRun.user_message,
    ctx.artifactsDir,
    ctx.baseBranch,
    ctx.docsDir,
    ctx.issueContext,
    i === run.resume.startIteration ? run.resume.userInput : '',
    undefined, // rejectionReason
    state.lastOutput,
    {
      stateDir: ctx.stateDir,
      inputs: resolveRunInputs(ctx.workflowRun),
      ...listings,
      references: nodeTemplateReferences(run.promptTemplate, ctx),
    }
  );
  if (reask.attempt === 0) return basePrompt;
  // A same-session correction continues the thread that already holds this prompt and
  // the work it did, so it sends only the errors.
  if (run.capabilities.structuredOutputCorrection === 'same-session') {
    return structuredOutputCorrectionBlock(reask.errors);
  }
  // A fresh-session reask re-runs this iteration's prompt with the schema errors appended,
  // so the model is told WHAT was wrong rather than silently asked again.
  return `${basePrompt}\n\n---\n\nYour previous response did not match the required output schema:\n${reask.errors.map(e => `- ${e}`).join('\n')}\n\nRespond again with output that satisfies the schema exactly.`;
}
