import { finishNodeExecution, observeExecutionSpend } from '../../../node-execution';
import { isWorkflowExecutionInterruption } from '../../../execution-interruption';
import { signaledCompletion } from '../../loop-completion';
import { requireProvider, modelCallUsageSchema, reportedCostUsd } from '@archon/provider-contract';
import {
  persistedOutputContract,
  serializeDeferredNodeUsage,
  serializeNodeOutput,
  type NodeExecutionResult,
} from '../../../node-record-serialization';
import { declaredOutputPathsFromSchema } from '../../../output-ref';
import type { NodeStateEventInput } from '../../../store';
import {
  nodeExecutionMetadataSchema,
  type NodeExecutionRecord,
} from '../../../schemas/node-execution';
import {
  NodeEventWriteError,
  persistNodeEvent,
  recordDerivedNodeState,
  recordNodeState,
} from '../../../node-event-write';
import type { SendQueryOptions, ProviderCapabilities, TokenUsage } from '@archon/provider-contract';
import type {
  ApprovalContext,
  LoopNode,
  EffortLevel,
  LoopGateRunMetadata,
  WorkflowRun,
} from '../../../schemas';
import { nodeInvocationKey, readableRequestEvidence } from '../../../node-record-reader';
import { isApprovalContext } from '../../../schemas';
import { createAttemptEventSequence } from '../../../provider-events';
import {
  COMPILED_LOOP_COMMAND,
  resolveIncludeOutputAliases,
  type LoopWithCompiledCommand,
} from '../../../compiled-command';
import { describeUnmetCompletion } from '../../../executor-shared';
import { safeSendMessage } from '../../../platform-messages';
import { type TierName } from '../../../model-validation';
import { getLog } from '../../log';
import { incrementalLoopUsage, sumTokenUsage } from '../../usage';
import { loadNodeCommandPrompt } from '../../node-source';
import {
  aiNodeEnvironment,
  beginExecution,
  observeNodeCheckout,
  type RunLayersContext,
  type SessionCheckpoint,
} from '../../run-context';
import { getEffectiveNodeRetryConfig } from '../../retry';
import { attemptSpend } from '../../../run-budget';
import {
  failLoopNode,
  loopSpend,
  type LoopResume,
  type LoopRun,
  type LoopState,
} from './loop-state';
import { completeLoop, runLoopIteration } from './iteration';

/**
 * Narrow the token usage a loop gate persisted in its approval context (#2333).
 *
 * `metadata.approval` is free-form JSON read back from the DB and `isApprovalContext`
 * only vouches for nodeId/message, so the declared type carries no runtime authority
 * here: a run paused by a build that predates the field has none, and a malformed or
 * non-finite value must be dropped rather than persisted onward as a number a
 * consumer would believe.
 */
function readSignaledTokens(
  raw: unknown,
  context: { workflowRunId: string; nodeId: string }
): TokenUsage | undefined {
  if (raw === undefined || raw === null) return undefined;
  const invalid = (): undefined => {
    getLog().warn({ ...context, tokens: raw }, 'dag_loop.signaled_tokens_invalid_ignored');
    return undefined;
  };
  if (typeof raw !== 'object') return invalid();
  const { input, output, cacheRead, cacheWrite, cachePartial, calls, callsPartial } = raw as {
    input?: unknown;
    output?: unknown;
    cacheRead?: unknown;
    cacheWrite?: unknown;
    cachePartial?: unknown;
    calls?: unknown;
    callsPartial?: unknown;
  };
  if (
    typeof input !== 'number' ||
    typeof output !== 'number' ||
    !Number.isFinite(input) ||
    !Number.isFinite(output)
  )
    return invalid();
  // Absent `calls` means no breakdown; present but unreadable marks the breakdown partial.
  const parsedCalls =
    calls === undefined ? undefined : modelCallUsageSchema.array().safeParse(calls);
  if (parsedCalls?.success === false) {
    getLog().warn(
      { ...context, callsType: Array.isArray(calls) ? 'array' : typeof calls },
      'dag_loop.signaled_calls_invalid_ignored'
    );
  }
  return sumTokenUsage(
    [
      {
        input,
        output,
        ...(cacheRead !== undefined ? { cacheRead: cacheRead as number } : {}),
        ...(cacheWrite !== undefined ? { cacheWrite: cacheWrite as number } : {}),
        // A loop that paused on incomplete usage must not resume claiming exact totals.
        ...(cachePartial === true ? { cachePartial: true as const } : {}),
        ...(parsedCalls?.success ? { calls: parsedCalls.data } : {}),
        ...(callsPartial === true || parsedCalls?.success === false
          ? { callsPartial: true as const }
          : {}),
      },
    ],
    context
  );
}

/** Narrow the cumulative cost stored beside signaledTokens in a loop gate. */
function readSignaledCostUsd(
  raw: unknown,
  context: { workflowRunId: string; nodeId: string }
): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const cost = reportedCostUsd(raw);
  if (cost !== undefined) return cost;
  getLog().warn({ ...context, costUsd: raw }, 'dag_loop.signaled_cost_invalid_ignored');
  return undefined;
}

/**
 * Execute a loop node — runs the prompt until a declared completion channel fires or the
 * maximum iteration count is reached.
 *
 * Key behaviors:
 * - Returns NodeExecutionResult (not void) — DAG executor owns workflow lifecycle
 * - Receives upstream node outputs for $nodeId.output substitution
 * - Does not write current_step_index (DAG tracks per-node completion)
 */
export async function executeLoopNode(
  ctx: RunLayersContext,
  node: LoopNode,
  workflowProvider: string,
  resolvedOptions: SendQueryOptions | undefined,
  resolvedModel?: string,
  resolvedTier?: TierName,
  resolvedEffort?: EffortLevel,
  checkpointSession?: SessionCheckpoint
): Promise<NodeExecutionResult> {
  const { deps, workflowRun, logDir } = ctx;
  const msgContext = { workflowId: workflowRun.id, nodeName: node.id };
  // Namespaced persisted step_name when this loop node runs inside a loop_group body
  // ('' → node.id at top level, #2090). The loop's own per-iteration number lives in
  // each event's data (`iteration`), so no separate iteration param is threaded here.
  const stepName = ctx.stepNamePrefix + node.id;

  // A bare approval completes the captured execution without starting another attempt.
  // Feedback continues the invocation with a new attempt and the currently resolved binding.
  getLog().info({ nodeId: node.id, type: 'loop' }, 'loop_node.started');

  const newExecution = beginExecution(ctx, node, {
    provider: workflowProvider,
    model: resolvedModel,
    tier: resolvedTier,
    effort: resolvedEffort,
  });
  const resume = readLoopResume(workflowRun, node, newExecution);
  const { savedExecution } = resume;
  const state = initialLoopState(resume, newExecution);
  const finalized = await finalizeOnBareApprove(ctx, node, {
    stepName,
    resume,
    savedExecution,
    sessionId: state.sessionId,
    checkpointSession,
  });
  if (finalized !== undefined) return finalized;

  // Resolve AI client — fail fast with descriptive error
  let aiClient: ReturnType<typeof deps.getAgentProvider>;
  let capabilities: ProviderCapabilities;
  try {
    capabilities = requireProvider(deps.providers, workflowProvider).capabilities;
    aiClient = deps.getAgentProvider(workflowProvider);
  } catch (error) {
    const err = error as Error;
    const errorMsg = `Invalid provider '${workflowProvider}' for loop node '${node.id}'. Check workflow YAML or .archon/config.yaml. Original: ${err.message}`;
    getLog().error(
      { err, nodeId: node.id, provider: workflowProvider },
      'loop_node.provider_failed'
    );
    return failLoopNode(ctx, node.id, state, errorMsg, {
      failureKind: 'config',
      ...loopSpend(state),
    });
  }

  const execution = await beginLoopAttempt(ctx, node, savedExecution, {
    provider: workflowProvider,
    model: resolvedModel,
    tier: resolvedTier,
    effort: resolvedEffort,
    capabilities,
  });
  state.execution = execution;
  ctx.currentExecution = execution;
  const iterationEnv = { ...resolvedOptions?.env, ...aiNodeEnvironment(ctx, execution) };
  state.stopReason = undefined;
  await recordNodeState(
    { store: deps.store, logDir },
    {
      ...execution,
      lifecycle: { status: 'started' },
    }
  );

  const loopPromptTemplate = await resolveLoopPromptTemplate(ctx, node, stepName, resume, state);
  if (typeof loopPromptTemplate !== 'string') return loopPromptTemplate;

  const run: LoopRun = {
    ctx,
    node,
    stepName,
    msgContext,
    workflowProvider,
    resolvedOptions,
    aiClient,
    capabilities,
    iterationEnv,
    attemptEvents: createAttemptEventSequence(execution.attempt.id),
    promptTemplate: loopPromptTemplate,
    resume,
    retryConfig: getEffectiveNodeRetryConfig(node),
    checkpointSession,
    activity: { at: 0 },
  };
  for (let i = resume.startIteration; i <= resume.iterationLimit; i++) {
    const result = await runSettledLoopIteration(run, state, i);
    if (result !== undefined) return result;
  }

  return endAtIterationLimit(run, state);
}

function initialLoopState(
  resume: LoopResume & { savedExecution: NodeExecutionRecord | undefined },
  newExecution: NodeExecutionRecord
): LoopState {
  const { savedExecution } = resume;
  const resumedExecution = savedExecution ?? newExecution;
  return {
    execution: resumedExecution,
    lastStartedIteration: resume.startIteration - 1,
    // A resumed gate follows a provider-backed iteration and carries its spend forward.
    providerCalled: resume.gate !== undefined,
    sessionId: resume.gate?.sessionId ?? undefined,
    stopReason:
      resumedExecution.spend.stopReason.source === 'provider'
        ? resumedExecution.spend.stopReason.value
        : undefined,
    numTurns:
      resumedExecution.spend.numTurns.source === 'provider'
        ? resumedExecution.spend.numTurns.value
        : undefined,
    resolvedModel: undefined,
    costUsd: resume.costUsd,
    costKnown: resume.priorCostKnown,
    tokens: resume.tokens,
    tokensUnknown:
      savedExecution?.spend.tokens.source === 'unavailable' &&
      savedExecution.spend.tokens.reason === 'incomplete',
    // A resumed loop continues from the paused iteration, so its output stays the
    // previous output for $LOOP_PREV_OUTPUT and until_bash.
    lastOutput: resume.gate?.iterationOutput ?? '',
    lastStructuredOutput: undefined,
    backgroundTasksIncomplete: new Set<string>(),
  };
}

/**
 * Begin the execution record the iterations run under. A continuation after an
 * interactive gate is the same invocation: it keeps the invocation (and its checkout
 * start), the start time and any incomplete token accounting the paused attempt recorded.
 */
async function beginLoopAttempt(
  ctx: RunLayersContext,
  node: LoopNode,
  savedExecution: NodeExecutionRecord | undefined,
  binding: Omit<Parameters<typeof beginExecution>[2], 'checkoutStart'>
): Promise<NodeExecutionRecord> {
  if (savedExecution !== undefined) ctx.nodeInvocation = savedExecution.invocation;
  const execution = beginExecution(ctx, node, {
    ...binding,
    checkoutStart: await observeNodeCheckout(ctx),
  });
  if (savedExecution === undefined) return execution;
  execution.timing.startedAt = savedExecution.timing.startedAt;
  if (
    savedExecution.spend.tokens.source === 'unavailable' &&
    savedExecution.spend.tokens.reason === 'incomplete'
  ) {
    execution.spend.tokens = savedExecution.spend.tokens;
  }
  return execution;
}

/**
 * Resolve the iteration prompt source once per run/node. The interactive gate
 * persists the resolved template (`commandSnapshot` in the pause context) for
 * both inline and command-backed loops, so a persisted snapshot takes precedence.
 * The schema guarantees exactly one of prompt/command is defined.
 */
async function resolveLoopPromptTemplate(
  ctx: RunLayersContext,
  node: LoopNode,
  stepName: string,
  resume: LoopResume,
  state: LoopState
): Promise<string | NodeExecutionResult> {
  const loop = node.loop;
  if (typeof resume.gate?.commandSnapshot === 'string') return resume.gate.commandSnapshot;
  if (typeof loop.command === 'string') {
    return resolveCommandPromptTemplate(ctx, node, loop.command, stepName, state);
  }
  if (typeof loop.prompt === 'string') return loop.prompt;
  // Unreachable: superRefine on loopNodeConfigSchema enforces exactly-one.
  throw new Error(
    `Loop node '${node.id}' has neither 'loop.prompt' nor 'loop.command' — schema invariant violated`
  );
}

/**
 * Included loops retain their command identity plus a load-time compiled prompt/error;
 * rediscovery after a pause cannot change their running prompt. Other command loops load
 * the command now.
 */
async function resolveCommandPromptTemplate(
  ctx: RunLayersContext,
  node: LoopNode,
  command: string,
  stepName: string,
  state: LoopState
): Promise<string | NodeExecutionResult> {
  const compiled = (node.loop as LoopNode['loop'] & LoopWithCompiledCommand)[COMPILED_LOOP_COMMAND];
  const failConfig = (message: string): Promise<NodeExecutionResult> =>
    failLoopNode(ctx, node.id, state, message, {
      failureKind: 'config',
      data: { command },
      ...loopSpend(state),
    });
  const hasCompiledError = compiled !== undefined && typeof compiled.error === 'string';
  const hasCompiledPrompt = compiled !== undefined && typeof compiled.prompt === 'string';
  if (hasCompiledError && !hasCompiledPrompt) {
    getLog().error(
      { nodeId: node.id, command, error: compiled.error },
      'loop_node.command_compilation_failed'
    );
    return failConfig(compiled.error);
  }
  if (hasCompiledPrompt && !hasCompiledError) return compiled.prompt;
  if (compiled !== undefined) {
    getLog().error(
      { nodeId: node.id, command, compiled },
      'loop_node.command_compilation_metadata_invalid'
    );
    return failConfig(
      `Loop node '${node.id}' has malformed compiled command metadata for '${command}' — expected exactly one string prompt or error.`
    );
  }
  const promptResult = await loadNodeCommandPrompt(ctx, command, stepName);
  if (!promptResult.success) {
    getLog().error(
      { nodeId: node.id, command, error: promptResult.message },
      'loop_node.command_load_failed'
    );
    return failConfig(promptResult.message);
  }
  return resolveIncludeOutputAliases(node, promptResult.content);
}

/** A loop that ran out of iterations unmet: it fails, or completes under `on_exhausted: complete`. */
async function endAtIterationLimit(run: LoopRun, state: LoopState): Promise<NodeExecutionResult> {
  const { ctx, node, resume } = run;
  const { startIteration, iterationLimit } = resume;
  // A bare approve past the cap resumes beyond iterationLimit and runs nothing.
  const iterations = Math.max(iterationLimit, startIteration - 1);
  if (node.loop.on_exhausted === 'complete') {
    getLog().info(
      { nodeId: node.id, maxIterations: iterationLimit },
      'loop_node.max_iterations_reached_completed'
    );
    return completeLoop(run, state, iterations, iterationLimit);
  }
  const errorMsg = `Loop node '${node.id}' exceeded max iterations (${String(iterationLimit)}) ${describeUnmetCompletion(node.loop)}`;
  getLog().warn(
    { nodeId: node.id, maxIterations: iterationLimit, signal: node.loop.until },
    'loop_node.max_iterations_reached'
  );
  await safeSendMessage(ctx.platform, ctx.conversationId, errorMsg, run.msgContext);
  return failLoopNode(ctx, node.id, state, errorMsg, {
    failureKind: 'max_iterations',
    output: state.lastOutput,
    ...loopSpend(state),
    loopIterations: iterations,
    data: { maxIterations: iterationLimit },
  });
}

async function runSettledLoopIteration(
  run: LoopRun,
  state: LoopState,
  i: number
): Promise<NodeExecutionResult | undefined> {
  try {
    return await runLoopIteration(run, state, i);
  } catch (error) {
    if (isWorkflowExecutionInterruption(error)) {
      await preserveInterruptedLoopUsage(run, state);
      throw error;
    }
    if (error instanceof NodeEventWriteError) throw error;
    const { ctx, node } = run;
    const message = error instanceof Error ? error.message : String(error);
    getLog().error({ err: error, nodeId: node.id, iteration: i }, 'loop_node.execution_failed');
    const failed = await failLoopNode(ctx, node.id, state, message, {
      failureKind: 'unknown',
      ...loopSpend(state),
      loopIterations: state.lastStartedIteration,
      data: { iteration: i },
    });
    await safeSendMessage(
      ctx.platform,
      ctx.conversationId,
      `Loop node '${node.id}' failed: ${message}`,
      run.msgContext
    );
    return failed;
  }
}

async function preserveInterruptedLoopUsage(run: LoopRun, state: LoopState): Promise<void> {
  const { ctx } = run;
  try {
    const cumulative = {
      ...state.execution,
      spend: observeExecutionSpend(state.execution.spend, {
        ...loopSpend(state),
        costPartial: !state.costKnown,
      }),
    };
    const baseline =
      run.resume.gate === undefined
        ? undefined
        : observeExecutionSpend(state.execution.spend, {
            tokens: run.resume.tokens,
            costUsd: run.resume.costUsd,
            costPartial: !run.resume.priorCostKnown,
          });
    const incremental = incrementalLoopUsage(serializeNodeOutput(cumulative), baseline);
    await persistNodeEvent(
      ctx.deps.store,
      serializeDeferredNodeUsage(
        {
          ...state.execution,
          spend: observeExecutionSpend(cumulative.spend, {
            ...incremental,
            tokensUnknown: state.tokensUnknown,
            costPartial: !state.costKnown,
          }),
        },
        baseline
      )
    );
  } catch (usageError) {
    getLog().error(
      { err: usageError, workflowRunId: ctx.workflowRun.id, nodeId: run.node.id },
      'loop_node.interrupted_usage_write_failed'
    );
  }
}

function readLoopGate(
  workflowRun: WorkflowRun,
  node: LoopNode,
  execution: NodeExecutionRecord
): {
  gate: ApprovalContext | undefined;
  savedExecution: NodeExecutionRecord | undefined;
} {
  const savedApproval = workflowRun.metadata?.approval;
  let gate =
    isApprovalContext(savedApproval) &&
    savedApproval.type === 'interactive_loop' &&
    savedApproval.nodeId === node.id
      ? savedApproval
      : undefined;
  let savedExecution =
    gate?.execution === undefined
      ? undefined
      : nodeExecutionMetadataSchema.parse(
          readableRequestEvidence(
            gate.execution,
            { spend: ['spend'] },
            { runId: workflowRun.id, path: node.id }
          )
        );
  if (
    savedExecution !== undefined &&
    nodeInvocationKey(savedExecution.path, savedExecution.invocation.loopPath) !==
      nodeInvocationKey(execution.path, execution.invocation.loopPath)
  ) {
    gate = undefined;
    savedExecution = undefined;
  }
  if (
    savedExecution !== undefined &&
    (savedExecution.runId !== workflowRun.id || savedExecution.node.kind !== 'loop')
  ) {
    throw new Error(
      `Loop execution identity does not match '${execution.path}' in run ${workflowRun.id}`
    );
  }
  const savedSpend = attemptSpend(savedExecution);
  if (
    savedExecution !== undefined &&
    savedSpend.kind === 'unavailable' &&
    savedSpend.reason === 'invalid'
  ) {
    savedExecution = {
      ...savedExecution,
      spend: {
        ...savedExecution.spend,
        costUsd: { source: 'unavailable', reason: 'invalid' },
      },
    };
  }
  return { gate, savedExecution };
}

function readLoopResume(
  workflowRun: WorkflowRun,
  node: LoopNode,
  execution: NodeExecutionRecord
): LoopResume & { savedExecution: NodeExecutionRecord | undefined } {
  const { gate, savedExecution } = readLoopGate(workflowRun, node, execution);
  const startIteration = gate !== undefined ? (gate.iteration ?? 0) + 1 : 1;
  const loopGateRunMeta = (workflowRun.metadata ?? {}) as LoopGateRunMetadata;
  const feedbackGiven = gate !== undefined && loopGateRunMeta.loop_feedback_given === true;
  const persistedUsageContext = { workflowRunId: workflowRun.id, nodeId: node.id };
  let costUsd: number | undefined;
  let tokens: TokenUsage | undefined;
  if (savedExecution !== undefined) {
    const spend = savedExecution.spend;
    costUsd = spend.costUsd.source === 'provider' ? spend.costUsd.value : undefined;
    tokens = spend.tokens.source === 'provider' ? spend.tokens.value : undefined;
  } else if (gate !== undefined) {
    costUsd = readSignaledCostUsd(gate.signaledCostUsd, persistedUsageContext);
    tokens = readSignaledTokens(gate.signaledTokens, persistedUsageContext);
  }
  return {
    savedExecution,
    gate,
    startIteration,
    userInput: gate !== undefined ? (loopGateRunMeta.loop_user_input ?? '') : '',
    feedbackGiven,
    // Like a loop group: feedback on this node's gate authorizes one fresh iteration past the
    // autonomous bound; a bare approve does not.
    iterationLimit:
      gate !== undefined && feedbackGiven
        ? Math.max(node.loop.max_iterations, startIteration)
        : node.loop.max_iterations,
    costUsd,
    priorCostKnown: gate === undefined || attemptSpend(savedExecution).kind === 'known',
    tokens,
  };
}

/**
 * Finalize-on-approve (#2074): completes the captured execution from the signaled output
 * without starting another attempt. Runs BEFORE prompt-source resolution: a bare approve
 * never needs the prompt, so a command file deleted while the run sat paused cannot fail
 * the finalize.
 */
async function finalizeOnBareApprove(
  ctx: RunLayersContext,
  node: LoopNode,
  approval: {
    stepName: string;
    resume: LoopResume;
    savedExecution: NodeExecutionRecord | undefined;
    sessionId: string | undefined;
    checkpointSession: SessionCheckpoint | undefined;
  }
): Promise<NodeExecutionResult | undefined> {
  const { resume, sessionId, savedExecution } = approval;
  const signaled = await signaledCompletion(
    ctx,
    node,
    resume.gate,
    resume.feedbackGiven,
    async () => {
      if (sessionId !== undefined) await approval.checkpointSession?.(sessionId);
    }
  );
  if (signaled === undefined) return undefined;
  const { output: text, structuredOutput } = signaled;
  const usage = {
    ...(resume.costUsd !== undefined ? { costUsd: resume.costUsd } : {}),
    ...(!resume.priorCostKnown ? { costPartial: true } : {}),
    ...(resume.tokens !== undefined ? { tokens: resume.tokens } : {}),
  };
  const declaredOutputPaths = declaredOutputPathsFromSchema(node.output_format);
  if (savedExecution !== undefined) {
    return recordNodeState(
      { store: ctx.deps.store, logDir: ctx.logDir },
      finishNodeExecution(
        savedExecution,
        { status: 'completed' },
        {
          output: { text, structured: structuredOutput, declaredOutputPaths },
          ...usage,
          sessionId,
          // Approval does no execution work. Keep the duration observed before pause.
          durationMs: savedExecution.timing.durationMs,
        }
      )
    );
  }
  // Older paused loop gates may lack execution identity and observed start time.
  // Preserve their completion without inventing historical execution metadata.
  const event: NodeStateEventInput = {
    workflow_run_id: ctx.workflowRun.id,
    event_type: 'node_completed',
    step_name: approval.stepName,
    data: {
      node_output: text,
      ...(structuredOutput !== undefined ? { structured_output: structuredOutput } : {}),
      ...(declaredOutputPaths !== undefined ? persistedOutputContract(declaredOutputPaths) : {}),
      ...(usage.costUsd !== undefined ? { cost_usd: usage.costUsd } : {}),
      ...(usage.costPartial ? { cost_partial: true } : {}),
      ...(usage.tokens !== undefined ? { tokens: usage.tokens } : {}),
    },
  };
  await persistNodeEvent(ctx.deps.store, event);
  await recordDerivedNodeState({ logDir: ctx.logDir }, node, event);
  return {
    state: 'completed',
    output: text,
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
    ...(declaredOutputPaths !== undefined ? { declaredOutputPaths } : {}),
    ...usage,
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
}
