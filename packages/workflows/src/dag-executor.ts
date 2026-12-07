/**
 * DAG Workflow Executor
 *
 * Runs one pass of a `nodes:`-based workflow: refuses it before any node runs when a node
 * could not work (`dag/capability-preflight`), restores what earlier passes left
 * (`dag/resume-state`), walks the topological layers (`dag/run-layers`), keeps the run's
 * usage and budget durable whatever happens to the pass, and ends it (`dag/run-terminal`).
 * The run's outcome is written only by the completion write there.
 */

import { createBoundaryErrorHistory } from './dag/skip-node';
import { createProviderLimitDeadlineResolver } from './executor-shared';
import { serializeRunUsage } from './schemas/run-usage';
import { readInterruptedRunUsage } from './dag/interrupted-usage';
import { isWorkflowExecutionInterruption } from './execution-interruption';
import { createRunToolCallAttention } from './tool-call-attention';
import { liveSourceRoots, type WorkflowSourceRoots } from './workflow-source';
import { releaseUnreadableRunSource } from './source-release';
import { sourceReleaseNotice, spellWorkflowCommand } from './deps';
import type { WorkflowDeps } from './deps';
import type { ExecutionContext } from '@archon/provider-contract';
import { resolveRunExecutionMode, type ContainerRunContext } from './container-context';
import type { DagNode, ResolvedWorkflow, WorkflowRunNodeSession } from './schemas';
import { isTerminalRunStatus } from './schemas';
import { CONTINUATION_RETRY_MS, executionClaim } from './store';
import type {
  DagResumeSnapshot,
  IWorkflowStore,
  PersistedNodeOutput,
  PriorFailedNode,
} from './store';
import {
  RUN_BUDGET_REFUSED_EVENT_TYPE,
  RunBudgetRefusedError,
  createRunBudgetLedger,
  describeRunBudgetRefusal,
  runBudgetRefusalEventData,
  runBudgetStartRefusal,
  type RunBudgetLedger,
  type RunBudgetRefusal,
} from './run-budget';
import { logWorkflowError } from './logger';
import { safeSendMessage } from './platform-messages';
import { isTierName, selectModelRef } from './model-validation';
import { getLog } from './dag/log';
import { runUsageMismatch, type RunUsageFigures } from './dag/usage';
import { RunSourceUnreadableError } from './dag/node-source';
import { type RunInputs, type RunLayersContext } from './dag/run-context';
import {
  assertComposedFanOutCapabilities,
  assertRunCapabilities,
} from './dag/capability-preflight';
import { resolveFanOutChildDefinition } from './dag/nodes/compose-fan-out/compose-fan-out';
import { runLayers } from './dag/run-layers';
import { OperatorPauseBoundary } from './dag/operator-pause-boundary';
import { failRunOnUnknownOutcome } from './dag/unknown-outcome';
import { readLiveUnknownOutcomes } from './unknown-outcome';
import { publishContainerPause, type ContainerPauseReceipt } from './dag/pause';
import { restoreRunState, type RestoredRunState } from './dag/resume-state';
import { failRun, finishRun, skipIfStatusChanged } from './dag/run-terminal';
import { readCheckoutMark } from './checkout-mark';
import type { ReturnsCheckout } from './run-result';
import {
  announceContainerRun,
  suspendContainerForPause,
  reportContainerSuspension,
  recordContainerSuspendWarning,
} from './dag/container-gate';

/**
 * Usage a resumed run already consumed in earlier passes, rebuilt from its persisted
 * node completion, failure and deferred-usage events by `getDagResumeSnapshot`. Both axes travel
 * together because they are one concept — what this run has spent so far — and seeding
 * only one of them is how cost came to under-report every resumed run while tokens did
 * not (#2469).
 */
export type PriorRunUsage = Pick<DagResumeSnapshot, 'tokens' | 'tokensUnknown' | 'costUsd'>;

/** Inputs accepted by {@link executeDagWorkflow}. */
export interface ExecuteDagWorkflowOptions extends RunInputs {
  workflow: ResolvedWorkflow;
  priorCompletedNodes?: Map<string, PersistedNodeOutput>;
  /** Failures from before a pause, replayed instead of re-running their nodes. */
  replayedFailures?: ReadonlyMap<string, PriorFailedNode>;
  /**
   * Stable cross-invocation artifact scope dir (`scopes/<workflow>/<scope>/`),
   * resolved by executor.ts when the workflow uses session persistence (#1846).
   * Undefined otherwise — no mirroring, no cold-resume pointer.
   */
  scopeArtifactsDir?: string;
  /**
   * Execution context for this run (host by default; the container backend
   * threads a container context in Phase B). Threaded onto every node's
   * `RunLayersContext` so provider turns and subprocesses exec in the right place.
   */
  execContext?: ExecutionContext;
  /**
   * Container run context (Phase C): the write-back backend port + env id + policy.
   * Present only for container runs. Drives suspend-on-pause and the engine-level
   * write-back gate that runs after the last node before the run completes.
   */
  containerCtx?: ContainerRunContext;
  /** Cumulative usage restored on resume, from prior completion AND failure events. */
  priorUsage?: PriorRunUsage;
  /** Private run-scoped handles restored before a cold resume transitions to running. */
  priorNodeSessions?: readonly WorkflowRunNodeSession[];
  /**
   * Roots this run's commands and scripts are read from. Undefined here means the caller
   * has no capture (an in-process caller with a hand-built definition); the boundary below
   * normalizes it to live roots ONCE so nothing downstream has to.
   */
  workflowSourceRoots?: WorkflowSourceRoots;
  /** Observe the merge of the run's item's change; the completing run awaits it before its write. */
  observeItemMerge?: () => Promise<void>;
}

/**
 * Execute a complete DAG workflow.
 * Called from executeWorkflow() in executor.ts.
 */
export async function executeDagWorkflow(
  options: ExecuteDagWorkflowOptions
): Promise<
  string | undefined | ContainerPauseReceipt | { kind: 'source_release'; released: boolean }
> {
  const {
    deps,
    platform,
    conversationId,
    workflow,
    workflowRun,
    logDir,
    issueContext,
    priorCompletedNodes,
    execContext = { kind: 'host' },
    containerCtx,
    priorNodeSessions,
  } = options;
  const dagStartTime = Date.now();

  await preflightRun(options, execContext);

  const restored = restoreRunState(
    deps.store,
    workflow,
    workflowRun,
    priorCompletedNodes,
    priorNodeSessions
  );

  getLog().info(
    {
      workflowName: workflow.name,
      nodeCount: workflow.nodes.length,
      layerCount: workflow.plan.layers.length,
      hasIssueContext: !!issueContext,
      issueContextLength: issueContext?.length ?? 0,
    },
    'dag_workflow_starting'
  );

  const runCtx = await createRunContext(options, execContext, restored);
  const { runBudget } = runCtx;

  /** Log both figures when the run total and its node events disagree; never fails the run. */
  const reconcileRunUsage = async (): Promise<void> => {
    try {
      const events = await deps.store.getDagResumeSnapshot(workflowRun.id);
      const run: RunUsageFigures = {
        costUsd: runCtx.totalCostUsd,
        tokens: runCtx.totalTokens,
        tokensUnknown: runCtx.totalTokensUnknown,
      };
      const eventFigures: RunUsageFigures = {
        costUsd: events.costUsd,
        tokens: events.tokens,
        tokensUnknown: events.tokensUnknown,
      };
      const mismatched = runUsageMismatch(run, eventFigures);
      if (mismatched.length > 0) {
        getLog().error(
          { workflowRunId: workflowRun.id, mismatched, run, events: eventFigures },
          'dag.run_usage_reconciliation_mismatch'
        );
      }
    } catch (err) {
      getLog().warn(
        { err, workflowRunId: workflowRun.id },
        'dag.run_usage_reconciliation_read_failed'
      );
    }
  };

  /**
   * Persist what this run spent, whatever becomes of it (#2469).
   *
   * Usage used to be written in exactly one place — the metadata argument of
   * `completeWorkflowRun` below — which tied the record to a single outcome. A run
   * that burned tokens and then failed, was cancelled out of band, or paused at a
   * gate recorded no spend at all, and since `childOutcomeFromRun` reads cost and
   * tokens straight off the child's row, a fan-out aggregate silently became Σ of
   * *completed* children. With `all_done` the default join, that made partial failure
   * — the ordinary case — under-report with no warning.
   *
   * Every disposition below (container pause, external cancel/pause, the two failure
   * branches, the write-back gate, completion) is reached from the
   * one point where the accumulators are settled and identical, so the write belongs
   * HERE rather than in each of them. It goes through `updateWorkflowRun`, not the
   * terminal writers, because that merge carries no `WHERE status = 'running'` guard
   * and so still lands on a row another process has already flipped to `cancelled`.
   * Metadata first, terminal status after.
   *
   * Best-effort by design — a bookkeeping write must not fail an otherwise-fine run —
   * but never silent: the whole defect was a number quietly going missing.
   *
   * At debug or trace level this one point also compares the totals it writes with the
   * fold of the run's node events, the figure resume and terminal telemetry read.
   */
  const persistRunUsage = async (): Promise<void> => {
    const level = getLog().level;
    if (level === 'debug' || level === 'trace') await reconcileRunUsage();
    const usage = serializeRunUsage({
      costUsd: runCtx.totalCostUsd,
      tokens: runCtx.totalTokens,
      tokensUnknown: runCtx.totalTokensUnknown,
    });
    if (Object.keys(usage).length === 0) return;
    await deps.store
      .updateWorkflowRun(workflowRun.id, { metadata: usage })
      .catch((dbErr: Error) => {
        getLog().error(
          { err: dbErr, workflowRunId: workflowRun.id },
          'dag.run_usage_persist_failed'
        );
      });
  };

  /**
   * Fail the run on a budget refusal. Returns normally, like the other engine refusals,
   * so the outer executor catch does not emit a second failure. A run paused or cancelled
   * meanwhile keeps its status; its next pass rebuilds the ledger and refuses again.
   */
  const failRunForBudget = async (
    ledger: RunBudgetLedger,
    refusal: RunBudgetRefusal
  ): Promise<void> => {
    if (await skipIfStatusChanged(deps, workflowRun, 'dag.run_budget_refusal_status_changed'))
      return;
    const failMsg = describeRunBudgetRefusal(refusal, workflow.name);
    getLog().error({ workflowRunId: workflowRun.id, refusal }, 'dag.run_budget_refused');
    await deps.store.createWorkflowEvent({
      workflow_run_id: workflowRun.id,
      event_type: RUN_BUDGET_REFUSED_EVENT_TYPE,
      step_name: refusal.path,
      data: runBudgetRefusalEventData(refusal, ledger.limits, ledger.usage),
    });
    await logWorkflowError(logDir, workflowRun.id, failMsg, {
      ...(runCtx.totalCostUsd !== undefined ? { cost_usd: runCtx.totalCostUsd } : {}),
      ...(runCtx.totalTokens !== undefined ? { tokens: runCtx.totalTokens } : {}),
    }).catch((logErr: Error) => {
      getLog().error(
        { err: logErr, workflowRunId: workflowRun.id },
        'dag.workflow_error_log_write_failed'
      );
    });
    await safeSendMessage(platform, conversationId, `❌ ${failMsg}`, {
      workflowId: workflowRun.id,
    });
    await failRun(
      deps,
      workflowRun,
      workflow.name,
      failMsg,
      'budget_refused',
      'dag.run_budget_refused_fail'
    );
  };

  const startRefusal = runBudget && runBudgetStartRefusal(runBudget);
  if (runBudget !== undefined && startRefusal !== undefined) {
    await failRunForBudget(runBudget, startRefusal);
    return;
  }

  /**
   * Pause the run instead of failing it: this host could not read its source (#4209).
   * The release compares status and execution claim, so an operator's abandon or a
   * sibling gate that already moved the row wins. It runs after the layer settled, so
   * nothing of this run still executes here when another host may claim it.
   */
  const releaseRunForUnreadableSource = async (
    error: RunSourceUnreadableError
  ): Promise<boolean> => {
    getLog().warn(
      { workflowRunId: workflowRun.id, nodeId: error.nodeId, path: error.path, err: error.cause },
      'dag.run_released_source_unreadable'
    );
    const { released } = await releaseUnreadableRunSource(
      deps,
      platform,
      conversationId,
      workflowRun.id,
      {
        claimId: executionClaim(workflowRun.metadata),
        nodeId: error.nodeId,
        ...(error.path !== undefined ? { path: error.path } : {}),
        error: error.message,
        retryAt: new Date(Date.now() + CONTINUATION_RETRY_MS).toISOString(),
      },
      resolveRunExecutionMode(execContext, containerCtx, workflowRun.metadata)
    );
    if (!released) {
      getLog().info({ workflowRunId: workflowRun.id }, 'dag.source_release_skipped_status_changed');
      return false;
    }
    await safeSendMessage(
      platform,
      conversationId,
      sourceReleaseNotice(platform, workflowRun.id, {
        path: error.path,
        nodeId: error.nodeId,
        container: execContext.kind === 'container',
      }),
      { workflowId: workflowRun.id, nodeName: error.nodeId }
    );
    return true;
  };

  /**
   * runLayers guards almost everything, but a failed durable write (terminal status or
   * node event) escapes through its layer join. Persist the settled usage before rethrowing
   * that exact value (including an exotic `throw undefined`). Usage is best-effort. A
   * run-budget refusal also escapes the join; it fails the run here instead of
   * propagating. An unreadable source escapes it too; it is returned, so the tail persists
   * the settled usage and then releases the run.
   */
  const unwindRunLayers = async (
    error: unknown
  ): Promise<RunSourceUnreadableError | 'budget_failed'> => {
    if (
      error instanceof RunBudgetRefusedError ||
      error instanceof RunSourceUnreadableError ||
      isWorkflowExecutionInterruption(error)
    ) {
      await refreshUsageFromDurableRows(deps.store, workflowRun.id, runCtx, error);
    }
    if (error instanceof RunSourceUnreadableError) return error;
    await persistRunUsage();
    if (error instanceof RunBudgetRefusedError && runBudget !== undefined) {
      await failRunForBudget(runBudget, error.refusal);
      return 'budget_failed';
    }
    throw error;
  };

  /**
   * Pause the run for the operator's request the walk stopped for. Every node it started
   * has settled. The transition compares status and execution claim, so a cancel, an
   * abandon or another executor that moved the row first wins; the outcome reader then
   * reports whatever the row says. A container is suspended first, as at a gate.
   */
  const pauseForOperator = async (): Promise<void> => {
    const container =
      execContext.kind === 'container' && containerCtx ? { execContext, containerCtx } : undefined;
    const suspended = container && (await suspendContainerForPause(container.containerCtx));
    const { paused } = await deps.store.pauseWorkflowRunForOperator(
      workflowRun.id,
      executionClaim(workflowRun.metadata)
    );
    if (container && suspended) {
      await recordContainerSuspendWarning(deps, workflowRun.id, suspended);
      await reportContainerSuspension(
        deps,
        platform,
        conversationId,
        container.containerCtx,
        container.execContext,
        workflowRun.id,
        suspended
      );
    }
    if (!paused) {
      getLog().info({ workflowRunId: workflowRun.id }, 'dag.operator_pause_skipped_status_changed');
      return;
    }
    await safeSendMessage(
      platform,
      conversationId,
      `⏸️ Paused by an operator after its running nodes finished. Resume: \`${spellWorkflowCommand(platform, `resume ${workflowRun.id}`)}\``,
      { workflowId: workflowRun.id }
    );
  };

  const pauseBoundary = new OperatorPauseBoundary(deps.store, workflowRun.id);
  let sourceUnreadable: RunSourceUnreadableError | undefined;
  try {
    await runLayers(runCtx, pauseBoundary);
  } catch (error) {
    const unwound = await unwindRunLayers(error);
    if (unwound === 'budget_failed') return;
    sourceUnreadable = unwound;
  } finally {
    await runCtx.toolAttention.refresh();
  }

  await persistRunUsage();
  if (sourceUnreadable !== undefined) {
    // The host that claims a released run runs its failed nodes again, so a run holding a
    // live unknown outcome (a loop body's writer, say, before its group settled) fails.
    const unknown = await readLiveUnknownOutcomes(deps.store, workflowRun);
    if (unknown.length > 0) {
      await failRunOnUnknownOutcome(runCtx, unknown);
      return { kind: 'source_release', released: false };
    }
    return {
      kind: 'source_release',
      released: await releaseRunForUnreadableSource(sourceUnreadable),
    };
  }
  const boundary = runCtx.containerPause;
  // A run that ended during the pass (a failure whose outcome is unknown ends it at once) is
  // not suspended for a pause a sibling staged: the tally sees it ended.
  if (boundary?.publish !== undefined && (await runEnded(deps.store, workflowRun.id)))
    return finishRun({
      ...runCtx,
      workflow,
      containerCtx,
      observeItemMerge: options.observeItemMerge,
      startedAt: dagStartTime,
    });
  if (boundary?.publish !== undefined && execContext.kind === 'container' && containerCtx) {
    // Active Docker execs and required pass writes have settled; publication hands off ownership.
    const outcome = await suspendContainerForPause(containerCtx);
    return publishContainerPause(workflowRun.id, boundary, boundary.publish, async () => {
      await recordContainerSuspendWarning(deps, workflowRun.id, outcome);
      await reportContainerSuspension(
        deps,
        platform,
        conversationId,
        containerCtx,
        execContext,
        workflowRun.id,
        outcome
      );
    });
  }

  if (pauseBoundary.reached) {
    await pauseForOperator();
    return undefined;
  }

  return finishRun({
    ...runCtx,
    workflow,
    containerCtx,
    observeItemMerge: options.observeItemMerge,
    startedAt: dagStartTime,
  });
}

async function runEnded(
  store: Pick<IWorkflowStore, 'getWorkflowRunStatus'>,
  runId: string
): Promise<boolean> {
  const status = await store.getWorkflowRunStatus(runId);
  return status !== null && isTerminalRunStatus(status);
}

/** Refuses a run no node could work in, then announces a container run. */
async function preflightRun(
  options: ExecuteDagWorkflowOptions,
  execContext: ExecutionContext
): Promise<void> {
  const { deps, platform, conversationId, workflow, workflowRun, priorCompletedNodes } = options;
  assertRunCapabilities(
    deps.providers,
    workflow,
    options.workflowProvider,
    options.aiProfile,
    execContext
  );
  await assertComposedFanOutCapabilities(
    deps.providers,
    workflow.nodes,
    options.workflowProvider,
    options.aiProfile,
    include => resolveComposedBodyNodes(deps, options, include)
  );
  if (execContext.kind !== 'container') return;
  await announceContainerRun(
    deps,
    platform,
    conversationId,
    workflowRun.id,
    execContext,
    options.containerCtx,
    priorCompletedNodes !== undefined && priorCompletedNodes.size > 0
  );
}

/**
 * One composed fan-out body, resolved exactly as its own dispatch resolves it. `undefined`
 * when it does not resolve here: the composed node reports that itself, with the error that
 * fits it, so the run-level check must not pre-empt it with a different one.
 */
async function resolveComposedBodyNodes(
  deps: WorkflowDeps,
  options: Pick<ExecuteDagWorkflowOptions, 'cwd' | 'workflowSourceRoots'>,
  include: string
): Promise<readonly DagNode[] | undefined> {
  try {
    const resolved = await resolveFanOutChildDefinition(
      deps,
      options.cwd,
      include,
      options.workflowSourceRoots
    );
    return 'unresolved' in resolved ? undefined : resolved.definition.nodes;
  } catch (error) {
    getLog().warn(
      { include, err: error as Error },
      'dag.composed_fan_out_capability_preflight_unresolved'
    );
    return undefined;
  }
}

/**
 * The run's `returns:` node to observe. A run that takes no path lock marks its checkout
 * as its first pass begins, so completion can show nothing moved HEAD while it judged.
 */
async function returnsCheckout(
  {
    workflow,
    cwd,
    priorCompletedNodes,
  }: Pick<ExecuteDagWorkflowOptions, 'workflow' | 'cwd' | 'priorCompletedNodes'>,
  execContext: ExecutionContext
): Promise<ReturnsCheckout | undefined> {
  if (workflow.returns === undefined) return undefined;
  if (workflow.mutates_checkout !== false || (priorCompletedNodes?.size ?? 0) > 0)
    return { nodeId: workflow.returns };
  return { nodeId: workflow.returns, startMark: await readCheckoutMark(cwd, execContext) };
}

/**
 * The context the layers run in, seeded with what earlier passes left: restored node
 * outputs and sessions, prior usage, unfinished invocations and the run budget's ledger.
 *
 * runLayers mutates the context's mutable fields in place (nodeOutputs,
 * lastSequentialSession, usage accumulators); the executor reads them back for the
 * terminal tally. stepNamePrefix is '' for the top-level DAG so node event step_names are
 * the raw node ids. Fields stay explicit because spreading options would also copy
 * executor-only state into this context without an excess-property check.
 */
async function createRunContext(
  options: ExecuteDagWorkflowOptions,
  execContext: ExecutionContext,
  restored: RestoredRunState
): Promise<RunLayersContext> {
  const {
    deps,
    platform,
    conversationId,
    cwd,
    workflow,
    workflowRun,
    workflowProvider,
    workflowModel,
    artifactsDir,
    guardedScratchCleanup,
    stateDir,
    logDir,
    baseBranch,
    docsDir,
    config,
    configuredCommandFolder,
    issueContext,
    priorCompletedNodes,
    replayedFailures,
    aiProfile,
    workflowPreset,
    scopeArtifactsDir,
    containerCtx,
    runChildWorkflow,
    priorUsage,
    workflowSourceRoots,
  } = options;
  const { nodeOutputs, persistScope, itemScope, forkableSessionNodeIds, nodeSessionHandles } =
    restored;
  const workflowRef = selectModelRef(workflow.model, aiProfile);
  const workflowTier = workflowRef && isTierName(workflowRef) ? workflowRef : undefined;
  // A budget always seeds from the run's own rows, never from `priorUsage`: a re-driven
  // run can arrive without prior usage, and a reset ledger would replay spent work.
  const resumeSnapshot =
    priorCompletedNodes !== undefined || workflow.budget !== undefined
      ? await deps.store.getDagResumeSnapshot(workflowRun.id)
      : undefined;
  const unfinishedInvocations =
    priorCompletedNodes === undefined ? undefined : resumeSnapshot?.unfinishedInvocations;
  const runBudget =
    workflow.budget !== undefined && resumeSnapshot !== undefined
      ? createRunBudgetLedger(workflow.budget, resumeSnapshot.budget)
      : undefined;
  return {
    getReportedBoundaryErrors: createBoundaryErrorHistory(deps.store, workflowRun.id),
    containerPause: execContext.kind === 'container' && containerCtx ? {} : undefined,
    providerLimitDeadline: createProviderLimitDeadlineResolver(),
    toolAttention: createRunToolCallAttention({ store: deps.store, runId: workflowRun.id }),
    unfinishedInvocations,
    loopUsageBaselines:
      priorCompletedNodes === undefined ? undefined : resumeSnapshot?.loopUsageBaselines,
    reportedChildUsage: resumeSnapshot?.reportedChildUsage,
    unattributedChildUsagePaths: resumeSnapshot?.unattributedChildUsagePaths,
    runBudget,
    deps,
    platform,
    conversationId,
    cwd,
    execContext,
    runChildWorkflow,
    workflowRun,
    workflowName: workflow.name,
    workflowPack:
      workflow.pack === undefined
        ? undefined
        : { source: workflow.pack.source, key: workflow.pack.key },
    workflowSourceRoots: workflowSourceRoots ?? liveSourceRoots(cwd),
    config,
    workflowProvider,
    workflowModel,
    workflowLevelOptions: {
      effort: workflow.effort,
      fallbackModel: workflow.fallbackModel,
      betas: workflow.betas,
      sandbox: workflow.sandbox,
      webSearchMode: workflow.webSearchMode,
      workflowTier,
    },
    aiProfile,
    workflowPreset,
    artifactsDir,
    guardedScratchCleanup,
    stateDir,
    logDir,
    baseBranch,
    docsDir,
    configuredCommandFolder,
    issueContext,
    persistScope,
    itemScope,
    workflowPersistSessions: workflow.persist_sessions === true,
    // Scope-keyed persistence surface: without a scope key there is no durable
    // scope to mirror into or recover from, so the dir is dropped alongside it.
    scopeArtifactsDir: persistScope !== undefined ? scopeArtifactsDir : undefined,
    layers: workflow.plan.layers,
    nodeOutputs,
    priorCompletedNodes,
    replayedFailures,
    nodeSessionHandles,
    forkableSessionNodeIds,
    lastSequentialSession: undefined,
    warnedProviderConflicts: new Set<string>(),
    totalCostUsd: priorUsage?.costUsd,
    totalTokens: priorUsage?.tokens,
    totalTokensUnknown: priorUsage?.tokensUnknown,
    stepNamePrefix: '',
    returnsCheckout: await returnsCheckout(options, execContext),
    loopGroupPath: [],
    fanOutPath: [],
    loopBodyScopes: [],
  };
}

/**
 * The thunk that threw never reported its spend, nor did its settled siblings, so the
 * in-memory totals miss it. Rebuild from node events and child run telemetry.
 */
async function refreshUsageFromDurableRows(
  store: ExecuteDagWorkflowOptions['deps']['store'],
  workflowRunId: string,
  runCtx: RunLayersContext,
  error: unknown
): Promise<void> {
  try {
    const durable = await readInterruptedRunUsage(store, workflowRunId, error);
    runCtx.totalCostUsd = durable.costUsd;
    runCtx.totalTokens = durable.tokens;
    runCtx.totalTokensUnknown = durable.tokensUnknown;
  } catch (readError) {
    getLog().error({ err: readError as Error, workflowRunId }, 'dag.unwind_usage_refresh_failed');
  }
}
