import { reportedCostUsd } from '@archon/provider-contract';
import type { DagNode, AgentNode, ExecNode, WorkflowRun } from '../schemas';
import type { NodeFailureKind } from '../schemas/node-execution';
import type { StepRetryConfig } from '../schemas/retry';
import {
  type RetryClass,
  retryClassOf,
  effectiveRetryMaxRetries,
  getRetryDelayMs,
} from '../executor-shared';
import { maskFailureText } from '../failure-text';
import { safeSendMessage } from '../platform-messages';
import { shortError } from '../short-error';
import type { NodeExecutionResult } from '../node-record-serialization';
import {
  admitRunBudgetAttempt,
  RunBudgetRefusedError,
  runBudgetWorkUnitEvent,
  settleRunBudgetAttempt,
} from '../run-budget';
import { persistNodeEvent } from '../node-event-write';
import type { IWorkflowPlatform, WorkflowDeps } from '../deps';
import { stoppedAtOutputLimit } from './ai-turn';
import { type AttemptCheckout, recoverySummary } from './attempt-checkout';
import type { RunLayersContext } from './run-context';
import {
  readRunStatusAtBoundary,
  shouldContinueStreamingForStatus,
  waitForNodeRetry,
} from './run-control';
import { sumTokenUsage } from './usage';
import { getLog } from './log';

/** Default DAG node retry for TRANSIENT errors */
export const DEFAULT_NODE_MAX_RETRIES = 2;

export const DEFAULT_NODE_RETRY_DELAY_MS = 3000;

/** Which failures a node's `retry.on_error` re-runs. Absent means the default of {@link onErrorSelects}. */
export type RetryOnError = NonNullable<StepRetryConfig['on_error']>;

/**
 * Whether a node's `on_error` selects this retry class. `on_error` is a ladder: `transient` selects the transient, rate-limit and capacity classes;
 * `schema_unmet` adds a final output that did not meet its schema; `all` adds `unknown`.
 * `fatal` is never selected. Without `on_error` the classes are those of `schema_unmet`, but
 * that class gets only the one fresh attempt {@link retryPolicy} counts by itself.
 */
function onErrorSelects(retryClass: RetryClass, onError: RetryOnError | undefined): boolean {
  switch (retryClass) {
    case 'fatal':
      return false;
    case 'transient':
    case 'rate_limited':
    case 'overloaded':
      return true;
    case 'schema_unmet':
      return onError !== 'transient';
    case 'unknown':
      return onError === 'all';
  }
}

/**
 * Get effective retry config for a DAG node.
 */
export function getEffectiveNodeRetryConfig(node: DagNode): RetryConfig {
  if ('retry' in node && node.retry) {
    return {
      maxRetries: node.retry.max_attempts,
      delayMs: node.retry.delay_ms ?? DEFAULT_NODE_RETRY_DELAY_MS,
      onError: node.retry.on_error,
    };
  }
  return {
    maxRetries: DEFAULT_NODE_MAX_RETRIES,
    delayMs: DEFAULT_NODE_RETRY_DELAY_MS,
    onError: undefined,
  };
}

/**
 * Retry config for a deterministic (bash/script) node.
 *
 * Same field mapping as {@link getEffectiveNodeRetryConfig}, but deterministic
 * nodes get NO default: an absent `retry:` block returns `undefined` (single
 * attempt) rather than the AI-node default. Retry is strictly opt-in so side-effectful
 * scripts (deploys, `gh` mutations, external CLIs) are never silently re-run on a
 * transient-looking failure. Delegates so the two configs can't derive the retry block differently.
 */
export function getExplicitNodeRetryConfig(node: DagNode): RetryConfig | undefined {
  return 'retry' in node && node.retry ? getEffectiveNodeRetryConfig(node) : undefined;
}

/** What the retry loop reads from a failed attempt. */
export interface RetryableFailure {
  failureKind?: NodeFailureKind;
  error: string;
  /** The producer diagnosed its own output as deterministically wrong (#2453): no class re-runs it. */
  retryable?: false;
  /** Why the provider says the attempt's last reply stopped, when it says so. */
  stopReason?: string;
}

/**
 * The retry class of a failure that warrants another attempt, or `undefined` when it does
 * not. The one place a retry is decided, for every node type and for a `loop:` iteration.
 * The class comes from {@link retryClassOf}: the kind recorded where the attempt failed
 * decides, never its error text, and {@link onErrorSelects} decides whether the node's
 * `on_error` re-runs it. Fatal failures (credentials, quota and spend windows, config
 * errors, cancellation) are never retried.
 */
function retryableFailureClass(
  failure: RetryableFailure,
  onError: RetryOnError | undefined
): RetryClass | undefined {
  if (failure.retryable === false) return undefined;
  const retryClass = retryClassOf(failure.failureKind);
  return onErrorSelects(retryClass, onError) ? retryClass : undefined;
}

/**
 * Run one governed attempt under the run budget: admit and reserve a work unit, write
 * its durable record, run the attempt, then charge its spend. The executor reserves
 * after source preparation and before recording its attempt. Admission is synchronous
 * so parallel siblings cannot share the last unit.
 */
export async function runBudgetedAttempt(
  ctx: RunLayersContext,
  node: AgentNode | ExecNode,
  attempt: (reserve: () => Promise<void>) => Promise<NodeExecutionResult>
): Promise<NodeExecutionResult> {
  const ledger = ctx.runBudget;
  if (ledger === undefined) return attempt(async () => undefined);
  const path = ctx.stepNamePrefix + node.id;
  const reserve = async (): Promise<void> => {
    const refusal = admitRunBudgetAttempt(ledger, path);
    if (refusal !== undefined) throw new RunBudgetRefusedError(refusal);
    await persistNodeEvent(ctx.deps.store, runBudgetWorkUnitEvent(ctx.workflowRun.id, path));
  };
  const executionBefore = ctx.currentExecution;
  let result: NodeExecutionResult;
  try {
    result = await attempt(reserve);
  } catch (error) {
    // An agent attempt that started and then threw never reported its cost. One that
    // threw before starting made no provider call.
    if (node.kind === 'agent' && ctx.currentExecution !== executionBefore) {
      ledger.usage.costUnavailable ??= { path, reason: 'interrupted' };
    }
    throw error;
  }
  const settlement = settleRunBudgetAttempt(ledger, node.kind, path, result.execution);
  if (settlement !== undefined) throw new RunBudgetRefusedError(settlement);
  return result;
}

/** The node of a run whose attempts are retried, and where its retry notices and events go. */
interface RetryTarget {
  node: DagNode;
  platform: IWorkflowPlatform;
  conversationId: string;
  workflowRun: WorkflowRun;
  store: Pick<WorkflowDeps['store'], 'persistWorkflowEvent' | 'getWorkflowRunStatus'>;
  stepName: string;
  /** The `loop:` iteration whose attempts these are. */
  iteration?: number;
  /** What an agent's attempts run on; absent for a bash or script node, which has no provider and keeps its files. */
  agent?: RetriedAgent;
}

interface RetriedAgent {
  provider: string;
  /** Absent when Archon set none and the provider chooses. */
  model: string | undefined;
  checkout: AttemptCheckout;
}

/** A failed attempt that gets another one. */
interface RetriedFailure {
  retryClass: RetryClass;
  /** Zero-based: the retry this failure leads to. */
  retry: number;
  effectiveMaxRetries: number;
  delayMs: number;
  error: string;
  /** The attempt ended its turn and only its answer did not fit its format; not a reply cut off at the output limit. */
  missedFormat: boolean;
}

/**
 * What the surroundings do between a failed attempt and the next one, the wait included. It
 * returns the status that stops the retries, or `undefined` to go on.
 */
export type BeforeRetry = (failed: RetriedFailure) => Promise<string | undefined>;

export interface RetryConfig {
  maxRetries: number;
  delayMs: number;
  onError: RetryOnError | undefined;
}

/** How a retried run of attempts ended: an attempt's result, or a run that stopped between attempts. */
export type RetriedAttempts<R> = { kind: 'done'; result: R } | { kind: 'stopped'; status: string };

/**
 * The retry policy over one step's failures, asked once per failed attempt: the retry it leads
 * to, or `undefined` when the failure ends the step.
 *
 * Without `on_error`, an answer that missed its format gets one fresh attempt. It is counted
 * apart from `maxRetries`, so neither it nor the other retries use each other up.
 */
function retryPolicy({
  maxRetries,
  delayMs,
  onError,
}: RetryConfig): (failure: RetryableFailure) => RetriedFailure | undefined {
  // Once a rate-limited failure is seen, the budget widens to RATE_LIMIT_MAX_RETRIES
  // for the rest of the loop (#2706): load-shedding windows are minutes-scale, so the
  // node's own short maxRetries would exhaust before the provider recovers.
  let sawRateLimit = false;
  /** Retries counted against `maxRetries`. */
  let counted = 0;
  let freshAttempts = 0;
  return failure => {
    const retryClass = retryableFailureClass(failure, onError);
    if (retryClass === undefined) return undefined;
    const missedFormat = retryClass === 'schema_unmet' && !stoppedAtOutputLimit(failure.stopReason);
    const retry = counted + freshAttempts;
    const retried = {
      retryClass,
      retry,
      delayMs: getRetryDelayMs(retryClass, counted, delayMs),
      error: failure.error,
      missedFormat,
    };
    if (retryClass === 'schema_unmet' && onError === undefined) {
      if (!missedFormat || freshAttempts > 0) return undefined;
      freshAttempts = 1;
      return { ...retried, effectiveMaxRetries: retry + 1 };
    }
    sawRateLimit ||= retryClass === 'rate_limited';
    const limit = effectiveRetryMaxRetries(maxRetries, retryClass, sawRateLimit);
    if (counted >= limit) return undefined;
    counted++;
    return { ...retried, effectiveMaxRetries: limit + freshAttempts };
  };
}

/**
 * Run attempts with the shared retry loop: which failures are retried, how often, the
 * exponential backoff and the widened rate-limit budget. An agent node, a deterministic node
 * and a `loop:` iteration all retry through here, in a run and in a dry run; `beforeRetry` is
 * what differs. `failure` reads a failed result; `undefined` means it succeeded.
 */
export async function runAttemptsWithRetry<R>(
  retryConfig: RetryConfig,
  attempt: { run: () => Promise<R>; failure: (result: R) => RetryableFailure | undefined },
  beforeRetry: BeforeRetry
): Promise<RetriedAttempts<R>> {
  const nextRetry = retryPolicy(retryConfig);
  while (true) {
    const result = await attempt.run();
    const failure = attempt.failure(result);
    const retried = failure && nextRetry(failure);
    if (retried === undefined) return { kind: 'done', result };
    const status = await beforeRetry(retried);
    if (status !== undefined) return { kind: 'stopped', status };
  }
}

/**
 * A run's side of a retry: recover the checkout, announce the retry, wait out the delay, then read whether the run still
 * goes on. A missing run row stops the retries as `deleted`.
 */
export function runRetryBoundary(target: RetryTarget): BeforeRetry {
  return async failed => {
    await scheduleRetry(target, failed);
    const { store, workflowRun, stepName } = target;
    const status = await readRunStatusAtBoundary(store, workflowRun.id, stepName);
    return shouldContinueStreamingForStatus(status) ? undefined : (status ?? 'deleted');
  };
}

/**
 * Why an agent's attempt failed, for a chat that can be public. Masked here because a `loop:`
 * iteration's error arrives unmasked, and before it is shortened, so a cut never leaves part
 * of a secret.
 */
function retryReason(error: string, retryClass: RetryClass): string {
  return shortError(maskFailureText(error)) || `${retryClass} (no error text)`;
}

async function scheduleRetry(
  { node, platform, conversationId, workflowRun, store, stepName, iteration, agent }: RetryTarget,
  { retryClass, retry, effectiveMaxRetries, delayMs, error, missedFormat }: RetriedFailure
): Promise<void> {
  getLog().warn(
    {
      nodeId: node.id,
      ...(iteration !== undefined ? { iteration } : {}),
      attempt: retry + 1,
      maxRetries: effectiveMaxRetries,
      retryClass,
      delayMs,
      error,
    },
    'dag_node_transient_retry'
  );

  // Before the message and the event, so that they name what happened to the attempt's work,
  // and before the wait, which an operator may end.
  const recovery = await agent?.checkout.recover({ missedFormat });
  const summary = recovery && recoverySummary(recovery);
  const errorKind =
    retryClass === 'overloaded'
      ? 'provider capacity error'
      : retryClass === 'schema_unmet'
        ? 'output that did not meet its schema'
        : retryClass === 'unknown'
          ? 'error'
          : 'transient error';
  const subject = `\`${node.id}\`${iteration !== undefined ? ` iteration ${String(iteration)}` : ''}`;
  let ranOn = '';
  let reason = '';
  if (agent !== undefined) {
    const model = agent.model === undefined ? 'with its default model' : `/ \`${agent.model}\``;
    ranOn = ` on \`${agent.provider}\` ${model}`;
    reason = `\n\nReason: ${retryReason(error, retryClass)}`;
  }
  await safeSendMessage(
    platform,
    conversationId,
    `⚠️ Node ${subject} failed with ${errorKind}${ranOn} (attempt ${String(retry + 1)}/${String(effectiveMaxRetries + 1)}). Retrying in ${String(Math.round(delayMs / 1000))}s...${summary === undefined ? '' : ` ${summary}`}${reason}`,
    { workflowId: workflowRun.id, nodeName: node.id }
  );

  // Durable: the folds read this row as the node still running, so a schedule that
  // was acted on must not be missing from the record.
  await persistNodeEvent(store, {
    workflow_run_id: workflowRun.id,
    event_type: 'node_retry_scheduled',
    step_name: stepName,
    data: {
      nodeId: node.id,
      retry_class: retryClass,
      retry_attempt: retry + 1,
      max_retries: effectiveMaxRetries,
      delay_ms: delayMs,
      ...(iteration !== undefined ? { iteration } : {}),
      ...(recovery !== undefined ? { checkout_recovery: recovery } : {}),
    },
  });
  await waitForNodeRetry(store, workflowRun.id, node.id, delayMs);
}

/**
 * Run a node executor through {@link runAttemptsWithRetry}. Used by both the AI-node path in
 * `dispatchAgentNode` and {@link runDeterministicNodeWithRetry}. Usage is accumulated across
 * failed attempts so a later success still reports all paid work.
 *
 * Each attempt also writes its OWN terminal event carrying only that attempt's usage,
 * so the event log and this accumulated total agree rather than double-counting: two
 * attempts costing $0.02 then $0.03 leave two rows summing to $0.05, which is what this
 * returns. That is the "money burned" reading of a run's total — every attempt counts
 * (#2654 made failed rows contribute; see getDagResumeSnapshot for what that means).
 */
export async function runNodeRetryLoop(
  node: DagNode,
  retryConfig: RetryConfig,
  run: () => Promise<NodeExecutionResult>,
  beforeRetry: BeforeRetry
): Promise<NodeExecutionResult> {
  let usage: Pick<NodeExecutionResult, 'costUsd' | 'costPartial' | 'tokens' | 'tokensUnknown'> = {
    tokensUnknown: false,
  };
  const retried = await runAttemptsWithRetry(
    retryConfig,
    {
      run: async () => {
        const output = await run();
        usage = accumulateAttemptUsage(usage, output, node.id);
        return output;
      },
      failure: output => {
        if (output.state !== 'failed') return undefined;
        const stop = output.execution?.spend.stopReason;
        return stop?.source === 'provider' ? { ...output, stopReason: stop.value } : output;
      },
    },
    beforeRetry
  );
  const output: NodeExecutionResult =
    retried.kind === 'done'
      ? retried.result
      : {
          state: 'failed',
          output: '',
          error: `Workflow ${retried.status}`,
          failureKind: 'cancelled',
        };
  output.costUsd = usage.costUsd;
  output.costPartial = usage.costPartial;
  output.tokens = usage.tokens;
  output.tokensUnknown = usage.tokensUnknown;
  return output;
}

function accumulateAttemptUsage(
  accumulated: Pick<NodeExecutionResult, 'costUsd' | 'costPartial' | 'tokens' | 'tokensUnknown'>,
  output: NodeExecutionResult,
  nodeId: string
): Pick<NodeExecutionResult, 'costUsd' | 'costPartial' | 'tokens' | 'tokensUnknown'> {
  // The attempt's producer already warned about or marked an invalid cost; here it adds nothing.
  const attemptCost = reportedCostUsd(output.costUsd);
  const costUsd =
    attemptCost === undefined ? accumulated.costUsd : (accumulated.costUsd ?? 0) + attemptCost;
  const tokensUnknown = accumulated.tokensUnknown === true || output.tokensUnknown === true;
  let tokens = accumulated.tokens;
  if (tokensUnknown) {
    tokens = undefined;
  } else if (output.tokens !== undefined) {
    tokens = sumTokenUsage([...(tokens !== undefined ? [tokens] : []), output.tokens], { nodeId });
  }
  return {
    costUsd,
    costPartial: accumulated.costPartial === true || output.costPartial === true,
    tokens,
    tokensUnknown,
  };
}

/**
 * Run a deterministic (bash/script) node with opt-in retry.
 *
 * Deterministic nodes get exactly one attempt unless they declare an explicit
 * `retry:` block. When they do, the failures it selects are retried via the shared
 * {@link runNodeRetryLoop} (same exponential-backoff + FATAL-never-retried
 * semantics as AI nodes). The single-attempt default is preserved so scripts with
 * side effects aren't silently re-executed (#2088).
 */
export async function runDeterministicNodeWithRetry(
  node: DagNode,
  run: () => Promise<NodeExecutionResult>,
  beforeRetry: BeforeRetry
): Promise<NodeExecutionResult> {
  const retryConfig = getExplicitNodeRetryConfig(node);
  // No explicit retry: preserve the single-attempt deterministic-node default.
  if (!retryConfig) {
    return run();
  }
  return runNodeRetryLoop(node, retryConfig, run, beforeRetry);
}
