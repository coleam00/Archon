import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { foregroundCaller } from '../utils/calling-node';
import type { OwnedRunLease } from '../utils/owned-run-lease';
import { cliUserIdOf } from '../utils/cli-user';
import {
  WorkflowExecutionHandoffError,
  type IWorkflowEngine,
  type WorkflowResumeAdmission,
  type WorkflowRunSubscription,
} from '@archon/workflows/engine-port';
import { leasedResumeCursor } from '@archon/workflows/store';
import { resumeRefusalOf } from '@archon/core/operations/workflow-operations';
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { createCodebaseChildResolver } from '@archon/core/workflows/child-isolation-resolver';
import {
  registerOwnedRunTermination,
  registerResumePreparationTermination,
} from '../utils/owned-run-termination';
import { cliResumeRefusalError, getLog } from './workflow-shared';
import { type OpenToolCalls, presentRunResult, workflowEventLine } from './workflow-run-output';
import { maybePrintTierNotice } from './workflow-run-preflight';
import { readUnresolvedWriteback } from '@archon/core/workflows/run-container';
import { destroyRunContainer, warnPreservedContainer } from './workflow-isolation';
import type { PendingWaitContinuation } from './workflow-wait-continuation';
import {
  provisionWorkspace,
  recordConversationLaunch,
  type ForegroundLaunch,
  type RunWorkspace,
} from './workflow-run-launch';

type RunResult = Awaited<WorkflowResumeAdmission['settled']>;
type CommonRunOptions = Parameters<IWorkflowEngine['resume']>[0]['options'];
type OnExecutionClaimed = NonNullable<CommonRunOptions>['onExecutionClaimed'];

/** What the foreground wait observed; the signal teardown reads it while the run is live. */
interface RunExecution {
  result: RunResult | undefined;
  progress: WorkflowRunSubscription | undefined;
  /**
   * Set once container ownership passes on (a pause, handoff, or un-applied write-back),
   * so a signal during the final progress drain does not destroy it.
   */
  containerPreserved: boolean;
}

/** The container this process tears down: one the folder seam prepared an env for. */
function ownedContainer(
  workspace: RunWorkspace
): { backend: NonNullable<RunWorkspace['container']>['backend']; envId: string } | undefined {
  const container = workspace.container;
  return container?.envId ? { backend: container.backend, envId: container.envId } : undefined;
}

/**
 * Resume the run in this process, wait for it to settle, and report it.
 *
 * Graceful-termination guard rails (#1123) settle only THE run this process is
 * driving: the resumed run's own id, never a conversation-wide "active run" query,
 * which can match a run driven by another process (children share
 * parent_conversation_id).
 */
export async function executeOwnedRun(
  launch: ForegroundLaunch,
  lease: OwnedRunLease
): Promise<PendingWaitContinuation | undefined> {
  const { request, admission, workspace } = launch;
  const { host, options } = request;
  const ownedRunId = launch.resumable.id;
  const execution: RunExecution = {
    result: undefined,
    progress: undefined,
    containerPreserved: false,
  };
  let ownedExecutionClaim: string | null | undefined;
  const onExecutionClaimed: OnExecutionClaimed = claim => {
    ownedExecutionClaim = claim;
  };
  let deregisterTermination: (() => void) | undefined;
  const registerTermination = (): void => {
    deregisterTermination = registerOwnedRunTermination({
      store: host.deps.store,
      runId: ownedRunId,
      getExecutionClaim: () => ownedExecutionClaim,
      isExecutionSettled: () => execution.result !== undefined,
      logModule: 'cli.workflow',
      liveOwner: {
        isStopRequested: () => lease.isStopRequested(),
        close: () => lease.close(),
        registerTerminationPreparation: prepare => lease.registerTerminationPreparation(prepare),
      },
      detachedProcessOwner: request.detachedProcessOwner,
      teardown: signal =>
        teardownOnSignal(
          launch,
          execution,
          lease.isStopRequested() ? undefined : ownedRunId,
          signal
        ),
    });
  };

  // A successful run must not hide leaked resources behind CLI exit 0.
  let resourceCleanupError: Error | undefined;
  const preparationTermination = launch.resumesInContainer
    ? registerResumePreparationTermination()
    : undefined;
  if (!preparationTermination) registerTermination();
  try {
    // One-time-per-version notice when the workflow uses unconfigured tier keywords.
    await maybePrintTierNotice(
      host,
      admission.workflow,
      workspace.workingCwd,
      cliUserIdOf(admission.cliUser),
      options.quiet
    );
    await announceDispatch(launch);

    // Progress lines render from the run's committed rows, its sub-runs' included.
    // Subscribed before resume so the run's first row cannot be missed.
    if (!options.quiet) execution.progress = await subscribeProgress(launch, ownedRunId);
    // Leased before resume admission: an attempt racing a live owner stops here,
    // before the engine claims the run or the container restarts.
    await lease.start(ownedRunId).catch((error: unknown) => {
      // Another process owning a run being resumed is a refusal, reported as one.
      const refusal = resumeRefusalOf(error);
      throw refusal ? cliResumeRefusalError(refusal, error, launch.request.workflowName) : error;
    });
    preparationTermination?.signal.throwIfAborted();
    const prepareExecution = preparationTermination
      ? async (run: WorkflowRun) => {
          preparationTermination.signal.throwIfAborted();
          await provisionWorkspace(launch, run);
          preparationTermination.signal.throwIfAborted();
          await recordConversationLaunch(launch);
          preparationTermination.signal.throwIfAborted();
          registerTermination();
          preparationTermination.dispose();
          return {
            cwd: workspace.workingCwd,
            options: commonRunOptions(launch, onExecutionClaimed),
          };
        }
      : undefined;
    execution.result = await resumeRun(launch, lease, onExecutionClaimed, prepareExecution);
  } catch (error) {
    if (error instanceof WorkflowExecutionHandoffError) execution.containerPreserved = true;
    throw error;
  } finally {
    try {
      resourceCleanupError = await settleRun(launch, execution, ownedRunId, deregisterTermination);
    } finally {
      preparationTermination?.dispose();
    }
  }
  const { result } = execution;

  // Preserve the workflow failure when both execution and resource cleanup fail.
  if (resourceCleanupError && result?.success) {
    throw resourceCleanupError;
  }
  if (!result) {
    // The engine threw and it was re-thrown out of the try; this line is unreachable in
    // practice (the throw propagates), but it satisfies the narrowing below.
    throw new Error('Workflow did not produce a result.');
  }
  return presentRunResult({
    host,
    workflow: admission.workflow,
    result,
    adapter: launch.adapter,
    conversationId: launch.conversationId,
    detachedProcessOwner: request.detachedProcessOwner,
  });
}

async function teardownOnSignal(
  launch: ForegroundLaunch,
  execution: RunExecution,
  runId: string | undefined,
  signal: string
): Promise<void> {
  // Destroy the isolation container so Ctrl-C / SIGTERM doesn't orphan a
  // PRIVILEGED container — the forced exit bypasses the teardown `finally`.
  const container = ownedContainer(launch.workspace);
  if (container && !execution.containerPreserved) {
    try {
      await container.backend.destroy(container.envId);
      if (runId) await releaseRunResources(launch, runId);
    } catch (destroyErr) {
      console.error(
        `\nWARNING: could not remove the isolation container on ${signal}: ` +
          `${(destroyErr as Error).message}. Remove it manually: ` +
          'docker ps -a --filter label=diy.archon.managed=true'
      );
    }
  }
  if (runId && !container && !execution.containerPreserved)
    await releaseRunResources(launch, runId);
}

/**
 * Notify Web UI that a workflow is dispatching.
 * Mirrors the orchestrator dispatch message structure (category/segment/workflowDispatch),
 * but omits the rocket emoji and "(background)" qualifier since the CLI runs synchronously.
 * In the CLI path there is no separate worker conversation — the CLI itself
 * is both the dispatcher and the executor, so workerConversationId === conversationId.
 */
async function announceDispatch(launch: ForegroundLaunch): Promise<void> {
  const { adapter, conversationId } = launch;
  const workflowName = launch.admission.workflow.name;
  try {
    await adapter.sendMessage(conversationId, `Dispatching workflow: **${workflowName}**`, {
      category: 'workflow_dispatch_status',
      segment: 'new',
      workflowDispatch: { workerConversationId: conversationId, workflowName },
    });
  } catch (dispatchError) {
    getLog().warn(
      { err: dispatchError as Error, conversationId },
      'cli.workflow_dispatch_surface_failed'
    );
  }
}

async function subscribeProgress(
  launch: ForegroundLaunch,
  runId: string
): Promise<WorkflowRunSubscription | undefined> {
  const openToolCalls: OpenToolCalls = new Map();
  try {
    return await launch.request.host.engine.subscribe(runId, ({ event }) => {
      const line = workflowEventLine(event, false, openToolCalls);
      if (line !== undefined) process.stderr.write(`${line}\n`);
    });
  } catch (subscribeErr) {
    getLog().warn({ err: subscribeErr as Error, runId }, 'cli.workflow_progress_subscribe_failed');
    process.stderr.write(
      `[workflow] Progress output unavailable: ${(subscribeErr as Error).message}\n`
    );
    return undefined;
  }
}

function commonRunOptions(
  launch: ForegroundLaunch,
  onExecutionClaimed: OnExecutionClaimed
): CommonRunOptions {
  const { request, admission, codebase, workspace, codebaseDefaultBranch } = launch;
  // Container run context for the engine: the write-back backend port +
  // env id + policy. The executor drives suspend-on-pause and the write-back gate
  // through this. Absent for host/in-place runs.
  const container = ownedContainer(workspace);
  const overlayMode = workspace.container?.overlayMode;
  const containerRunCtx = container
    ? {
        envId: container.envId,
        writeBack: admission.workflow.container?.write_back ?? ('approve' as const),
        backend: container.backend,
        ...(overlayMode ? { overlayMode } : {}),
      }
    : undefined;
  return {
    codebaseId: codebase.id,
    source: admission.workflowEntry?.source,
    parseWarnings: admission.workflowEntry?.parseWarnings,
    baseBranch: codebaseDefaultBranch,
    execContext: workspace.execContext,
    container: containerRunCtx,
    resolveChildIsolation: createCodebaseChildResolver(
      request.host.records.isolation,
      codebase,
      {
        baseBranch: codebaseDefaultBranch,
        createdByPlatform: 'cli',
        createdByUserId: cliUserIdOf(admission.cliUser),
      },
      request.host.deps
    ),
    onExecutionClaimed,
    ...foregroundCaller(request.detachedProcessOwner),
  };
}

/** Resume the bound run and wait for it to settle. */
async function resumeRun(
  launch: ForegroundLaunch,
  lease: OwnedRunLease,
  onExecutionClaimed: OnExecutionClaimed,
  prepareExecution: Parameters<IWorkflowEngine['resume']>[0]['prepareExecution']
): Promise<RunResult> {
  const { request, admission, resumable } = launch;
  const { workflowName } = request;
  // The engine calls preparation only after it admits the run, and fails the run
  // when preparation throws.
  let admitted = false;
  const prepareAdmitted =
    prepareExecution &&
    ((run: WorkflowRun) => {
      admitted = true;
      return prepareExecution(run);
    });
  let resumeAdmission: WorkflowResumeAdmission;
  try {
    resumeAdmission = await request.host.engine.resume({
      platform: launch.adapter,
      conversationId: launch.conversationId,
      cwd: launch.workspace.workingCwd,
      legacyWorkflow: admission.workflow,
      userMessage: request.userMessage,
      run: resumable,
      cursor: leasedResumeCursor(request.options.continuationCursor, lease.ownerLease()),
      options: prepareAdmitted ? undefined : commonRunOptions(launch, onExecutionClaimed),
      ...(prepareAdmitted ? { prepareExecution: prepareAdmitted } : {}),
    });
  } catch (error) {
    // A refusal leaves the run unchanged, so it is no load or preparation failure.
    const refusal = resumeRefusalOf(error);
    if (refusal) throw cliResumeRefusalError(refusal, error, workflowName);
    const err = error as Error;
    if (admitted) {
      getLog().error(
        { err, workflowName, runId: resumable.id },
        'cli.workflow_resume_preparation_failed'
      );
      throw preparationFailedError(workflowName, resumable.id, err);
    }
    getLog().error(
      { err, workflowName, runId: resumable.id },
      'cli.workflow_hydrate_resume_failed'
    );
    throw new Error(
      `Cannot resume workflow '${workflowName}': failed to load prior run state — ${err.message}`,
      { cause: err }
    );
  }
  request.notifyResumeAccepted?.(resumeAdmission.runId);
  return resumeAdmission.settled;
}

function preparationFailedError(workflowName: string, runId: string, err: Error): Error {
  // The engine could not record the failure either: the row still says `running`, and
  // `resume` refuses a non-terminal run, so point at inspection instead.
  if (err instanceof TerminalStatusWriteError) {
    const failure = err.failure instanceof Error ? err.failure.message : String(err.failure);
    return new Error(
      `Workflow '${workflowName}' failed while preparing its resumed run — ${failure}\n` +
        `The run could not be marked failed (${err.message}), so it may still show as running. ` +
        `Inspect it with: archon workflow get ${runId}`,
      { cause: err }
    );
  }
  return new Error(
    `Workflow '${workflowName}' failed while preparing its resumed run — ${err.message}\n` +
      `The run is marked failed; resume it with: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}`,
    { cause: err }
  );
}

/**
 * A published pause relinquishes cleanup authority even when execution rejects.
 * Resumes that throw before returning a result also retain their overlay for retry,
 * including prepared-context validation failures.
 * Earlier setup failures still need teardown to avoid orphaning a privileged container.
 */
async function settleRun(
  launch: ForegroundLaunch,
  execution: RunExecution,
  runId: string,
  deregisterTermination: (() => void) | undefined
): Promise<Error | undefined> {
  const { result } = execution;
  const store = launch.request.host.deps.store;
  const container = ownedContainer(launch.workspace);
  const keepContainer =
    execution.containerPreserved ||
    Boolean(
      result && ('handedOff' in result || (result.success && 'paused' in result && result.paused))
    );
  if (keepContainer) deregisterTermination?.();
  // H2 — preserve the container+volume whenever the un-applied overlay is still the
  // only copy of the run's changes: a PAUSED run (awaiting the decision) OR a
  // TERMINAL run whose write-back never resolved (e.g. a partial applyChanges threw
  // → run failed with pending_writeback still un-applied). Destroying then would
  // silently discard the changes despite the "reconcile manually" message. A failed
  // run stays resumable, so `archon workflow resume --run <id>` re-runs the apply.
  let unresolvedWriteback = false;
  // Kept until the lookup below proves it may go: a signal mid-lookup must not
  // destroy an overlay that may be the only copy of the changes.
  execution.containerPreserved = true;
  if (container && !keepContainer && result?.workflowRunId) {
    unresolvedWriteback = await readUnresolvedWriteback(
      store,
      result.workflowRunId,
      container.envId
    );
  }
  execution.containerPreserved =
    (launch.resumesInContainer && result === undefined) || keepContainer || unresolvedWriteback;

  // Renders the rows the run committed since the last poll, up to its settled state.
  // Retain signal teardown only while this process still owns execution cleanup.
  await execution.progress?.close().catch((drainErr: unknown) => {
    getLog().warn({ err: drainErr as Error, runId }, 'cli.workflow_progress_drain_failed');
    process.stderr.write(
      `[workflow] Progress output may be incomplete: ${(drainErr as Error).message}\n`
    );
  });

  // Deregister the signal handlers now that the run's lifecycle is settled
  // (paused / completed / failed, or the throw propagating out of this
  // finally). A signal from here on gets default handling — the destructive
  // failWorkflowRun cleanup must never fire against a settled run (#1123),
  // and removal keeps repeated executeResumedRun attempts in one process from
  // stacking handlers.
  deregisterTermination?.();

  if (container && unresolvedWriteback) {
    warnPreservedContainer(container.envId, result?.workflowRunId);
  }
  if (container && !execution.containerPreserved) {
    const error = await destroyRunContainer(
      store,
      container.backend,
      container.envId,
      result?.workflowRunId
    );
    return error ?? (await releaseRunResources(launch, runId));
  }
  if (!execution.containerPreserved) return releaseRunResources(launch, runId);
  return undefined;
}

async function releaseRunResources(
  launch: ForegroundLaunch,
  runId: string
): Promise<Error | undefined> {
  try {
    const container = ownedContainer(launch.workspace);
    if (container) {
      await launch.request.host.deps.releaseRunResources?.(runId, (id, envId) =>
        container.backend.releaseVerificationImages(id, envId)
      );
    } else {
      await launch.request.host.deps.releaseRunResources?.(runId);
    }
  } catch (err) {
    getLog().warn({ err, runId }, 'cli.resource_release_failed');
    const error = new Error(`Run ${runId} retained verification images: ${String(err)}`, {
      cause: err,
    });
    console.error(`WARNING: ${error.message}`);
    return error;
  }
  return undefined;
}
