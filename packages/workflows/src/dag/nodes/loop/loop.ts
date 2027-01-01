import { isWorkflowExecutionInterruption } from '../../../execution-interruption';
import { exhaustLoop } from '../../loop-completion';
import { readLoopCheckpoint } from '../../loop-checkpoint';
import { requireProvider } from '@archon/provider-contract';
import type { NodeExecutionResult } from '../../../node-record-serialization';
import type { NodeExecutionRecord } from '../../../schemas/node-execution';
import { NodeEventWriteError, recordNodeState, recordedNodeError } from '../../../node-event-write';
import type { SendQueryOptions, ProviderCapabilities } from '@archon/provider-contract';
import type { LoopNode, EffortLevel } from '../../../schemas';
import { createAttemptEventSequence } from '../../../provider-events';
import {
  COMPILED_LOOP_COMMAND,
  resolveIncludeOutputAliases,
  type LoopWithCompiledCommand,
} from '../../../compiled-command';
import { safeSendMessage } from '../../../platform-messages';
import { type TierName } from '../../../model-validation';
import { getLog } from '../../log';
import { loadNodeCommandPrompt } from '../../node-source';
import {
  aiNodeEnvironment,
  beginExecution,
  observeNodeCheckout,
  type RunLayersContext,
  type SessionCheckpoint,
} from '../../run-context';
import { getEffectiveNodeRetryConfig } from '../../retry';
import {
  failLoopNode,
  loopSpend,
  preserveInterruptedLoopUsage,
  restoreCheckpoint,
  suspendLoop,
  type LoopRun,
  type LoopState,
} from './loop-state';
import { completeLoop, runLoopIteration } from './iteration';

/**
 * Execute a loop node — runs the prompt until a declared completion channel fires or the
 * maximum iteration count is reached.
 *
 * Key behaviors:
 * - Returns NodeExecutionResult (not void) — DAG executor owns workflow lifecycle
 * - Receives upstream node outputs for $nodeId.output substitution
 * - An operator's pause stops it between two rounds; a resume goes on with the next one. A
 *   resume after a failure or a crash starts at round one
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

  getLog().info({ nodeId: node.id, type: 'loop' }, 'loop_node.started');

  const binding = {
    provider: workflowProvider,
    model: resolvedModel,
    tier: resolvedTier,
    effort: resolvedEffort,
  };
  const checkpoint = await readLoopCheckpoint(ctx, stepName);
  const state = initialLoopState(beginExecution(ctx, node, binding));
  if (checkpoint !== undefined) restoreCheckpoint(state, checkpoint, workflowProvider);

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

  const execution = beginExecution(ctx, node, {
    ...binding,
    capabilities,
    checkoutStart: await observeNodeCheckout(ctx),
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

  const loopPromptTemplate = await resolveLoopPromptTemplate(ctx, node, stepName, state);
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
    retryConfig: getEffectiveNodeRetryConfig(node),
    checkpointSession,
    activity: { at: 0 },
  };
  const startIteration = checkpoint?.nextIteration ?? 1;
  for (let i = startIteration; i <= node.loop.max_iterations; i++) {
    // Asked between rounds only, so a resumed loop always makes progress.
    if (i > startIteration && (await ctx.operatorPause?.stopsHere()))
      return suspendLoop(run, state, i);
    const result = await runSettledLoopIteration(run, state, i);
    if (result !== undefined) return result;
  }

  return endAtIterationLimit(run, state, startIteration);
}

function initialLoopState(execution: NodeExecutionRecord): LoopState {
  return {
    execution,
    lastStartedIteration: 0,
    providerCalled: false,
    sessionId: undefined,
    stopReason: undefined,
    numTurns: undefined,
    resolvedModel: undefined,
    costUsd: undefined,
    costKnown: true,
    tokens: undefined,
    tokensUnknown: false,
    lastOutput: '',
    lastStructuredOutput: undefined,
    backgroundTasksIncomplete: new Set<string>(),
  };
}

/**
 * Resolve the iteration prompt source once per node execution. The schema guarantees
 * exactly one of prompt/command is defined.
 */
async function resolveLoopPromptTemplate(
  ctx: RunLayersContext,
  node: LoopNode,
  stepName: string,
  state: LoopState
): Promise<string | NodeExecutionResult> {
  const loop = node.loop;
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
 * rediscovery cannot change their running prompt. Other command loops load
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
async function endAtIterationLimit(
  run: LoopRun,
  state: LoopState,
  startIteration: number
): Promise<NodeExecutionResult> {
  const verdict = await exhaustLoop(run.ctx, run.node, {
    startIteration,
    iterationLimit: run.node.loop.max_iterations,
  });
  if (verdict.kind === 'complete') {
    return completeLoop(run, state, verdict.iterations, verdict.exhaustedAt);
  }
  return failLoopNode(run.ctx, run.node.id, state, verdict.message, {
    failureKind: 'max_iterations',
    output: state.lastOutput,
    ...loopSpend(state),
    loopIterations: verdict.iterations,
    data: { maxIterations: verdict.maxIterations },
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
      `Loop node '${node.id}' failed: ${recordedNodeError(failed)}`,
      run.msgContext
    );
    return failed;
  }
}
