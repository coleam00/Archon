import { ISOLATION_ENV_ID_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { releaseRunScratch } from '@archon/workflows/run-scratch';
import { COMPLETED_HOST_COMMAND_WARNING } from '@archon/workflows/host-command-cleanup';
import { isContainerRun } from '@archon/workflows/schemas/workflow-run';
import { readStartWait } from '@archon/workflows/schemas/start-wait';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { RunActor } from '../run-authorization';
import {
  RunLiveOwnerAlreadyOwnedError,
  startRunLiveOwner,
  type RunLiveOwner,
} from '../../services/run-live-owner';
import { releaseRunResources, type OperationContext } from './context';
import { unprovenOwnerAdvice } from '../../services/run-owner-endpoint';
import { probeRunExecutor } from './run-executor-probe';
import {
  cancelByOperator,
  cascadeCancelChildren,
  abandonOwnerFacts,
  describeAbandonOwner,
  recordAbandoned,
  stopLiveOwner,
  type AbandonOwnerOutcome,
  type AbandonWorkflowResult,
} from './teardown';

/**
 * Why cancel left a run unchanged.
 *
 * `not_running`: the run is neither pending nor running.
 * `starting`: the run has not started, but a live process is starting it, or it started
 *   while cancel was recording. Cancel does not guess which process owns it.
 * `no_owner_answered`: nothing answered for the run's executor on this host.
 *   Cancel never records `cancelled` for a run it cannot prove stopped; abandon is the
 *   operator's explicit call that the run is dead, so surfaces point there.
 * `not_stopped`: an owner answered but could not be stopped, its executor's endpoint could
 *   not be asked, or its container could not be confirmed.
 *
 * Whether abandon is the operator's next step is decided where the refusal is thrown, as
 * {@link CancelRefusedError.next}; no surface derives it from the reason.
 */
export type CancelRefusal = 'not_running' | 'starting' | 'no_owner_answered' | 'not_stopped';

/**
 * Cancel refused; the run is unchanged. The message states why. `next` is `'abandon'` when the
 * message advises abandoning the run once its process is confirmed gone; surfaces offer
 * abandon exactly then, spelled their own way.
 */
export class CancelRefusedError extends Error {
  constructor(
    readonly reason: CancelRefusal,
    message: string,
    readonly next?: 'abandon'
  ) {
    super(message);
    this.name = 'CancelRefusedError';
  }
}

/**
 * `cooperative`: the run and its unfinished sub-runs are recorded `cancelled`, and each
 * executor stops at its next status check. Either this
 * process executes the run, or the run has no live owner of its own and its executor
 * answers at another run's endpoint (`runExecutor`): a sub-run inside its root's process,
 * or a parent a finished sub-run's process continues. That process is not stopped: it
 * was started for another run. `cancelled` is false when the run finished first.
 * `stopped`: another live process owned the run; its process was stopped, with any output-holder warnings reported
 * before the run was recorded `cancelled`.
 * `pending`: the run had not started its workflow and no process was starting it; this
 * call recorded it `cancelled`, so its start never runs. No process is stopped and no
 * checkout is reclaimed.
 */
export type CancelWorkflowResult =
  | { kind: 'cooperative'; run: WorkflowRun; cancelled: boolean; cleanupWarnings?: string[] }
  | { kind: 'pending'; run: WorkflowRun; cleanupWarnings?: string[] }
  | ({ kind: 'stopped'; pid: number } & Omit<AbandonWorkflowResult, 'cancelled'>);

/**
 * The container a cancelled run owns, confirmed before its owner is stopped so a run
 * whose container cannot be accounted for is refused while it is still unchanged.
 */
async function confirmedRunContainer(
  ctx: OperationContext,
  run: WorkflowRun
): Promise<string | undefined> {
  if (!isContainerRun(run)) return undefined;
  const envId = run.metadata?.[ISOLATION_ENV_ID_METADATA_KEY];
  if (typeof envId !== 'string' || envId.trim().length === 0) {
    throw new CancelRefusedError(
      'not_stopped',
      `Cannot confirm the isolation container owned by run ${run.id}. ` +
        'The run was not changed; its container tracking ID is missing, so cancel cannot stop it. ' +
        'Stop its process and container yourself, confirm both are gone, then abandon the run.',
      'abandon'
    );
  }
  const env = await ctx.hostStore.isolation.getById(envId);
  if (env?.provider !== 'container') {
    throw new CancelRefusedError(
      'not_stopped',
      `Cannot confirm the isolation container owned by run ${run.id}. ` +
        'The run was not changed; inspect the managed containers before retrying or abandoning it.',
      'abandon'
    );
  }
  return envId;
}

/** A pending run is withdrawn before it starts; a running run has live work to stop. */
export function isCancellableRun(run: Pick<WorkflowRun, 'status'>): boolean {
  return run.status === 'pending' || run.status === 'running';
}

/**
 * Cancel a pending or running run, the same way on every surface.
 *
 * - Pending, and no owner holds it or answers for its executor: record `cancelled` while
 *   it is still pending (see {@link cancelPendingRun}).
 * - This process executes it, or it has no live owner of its own and its executor answers
 *   elsewhere: cooperative cancel (see {@link CancelWorkflowResult}).
 * - Another live process owns it, sub-run or not: stop that owner through the shared stop path
 *   (prove it, terminate its process tree, wait), then record `cancelled`.
 * - No owner answers, one cannot be asked, or the owner cannot be stopped: refuse with
 *   {@link CancelRefusedError} and leave the run unchanged. `cancelled` releases the
 *   run's worktree lock and resource slot, so it is never recorded on a guess.
 */
export async function cancelWorkflow(
  ctx: OperationContext,
  runId: string,
  actor: RunActor
): Promise<CancelWorkflowResult> {
  const run = await ctx.getRunOrThrow(runId, 'operations.workflow_cancel_lookup_failed');
  await ctx.assertMayAct(run, actor, 'cancel');
  if (!isCancellableRun(run)) {
    throw new CancelRefusedError(
      'not_running',
      `Cannot cancel run with status '${run.status}'. Only a pending or running run can be cancelled; ` +
        'abandon a paused or failed run instead.'
    );
  }
  if (run.status === 'pending') return cancelPendingRun(ctx, run);

  if (ctx.isRunOwnedByThisProcess(run.id)) return cooperativeCancel(ctx, run);

  const containerEnvId = await confirmedRunContainer(ctx, run);
  const owner = await stopLiveOwner(ctx, run);
  if (owner.kind === 'not_stopped')
    throw new CancelRefusedError('not_stopped', owner.message, owner.next);
  if (owner.kind === 'no_owner_answered') return cancelWithoutOwner(ctx, run, owner);

  if (containerEnvId) {
    try {
      await ctx.reclaimContainerEnv(containerEnvId, ctx.hostStore.isolation);
    } catch (error) {
      throw new CancelRefusedError(
        'not_stopped',
        'The owner process stopped, but the isolation container could not be confirmed stopped. ' +
          `Run state was not changed. ${(error as Error).message} ` +
          'Inspect the managed containers, then cancel again, or abandon the run once its container is gone.',
        'abandon'
      );
    }
  }

  const { cancelled, ...recorded } = await recordAbandoned(ctx, run, owner.cleanupWarnings);
  if (!cancelled) {
    const latest = await ctx.store.getWorkflowRun(run.id);
    throw new Error(
      'The owner process stopped, but cancellation did not win the run state transition. ' +
        `The run status is ${latest?.status ?? 'unknown'}; it was not reported as cancelled.`
    );
  }
  const cleanupWarnings = [...(recorded.cleanupWarnings ?? [])];
  // An output holder the stop left running may still write scratch.
  if (!owner.cleanupWarnings?.length) {
    await releaseRunScratch(run);
    cleanupWarnings.push(...(await releaseRunResources(ctx, run.id)));
  }
  return {
    kind: 'stopped',
    pid: owner.pid,
    ...recorded,
    ...(cleanupWarnings.length ? { cleanupWarnings } : {}),
  };
}

/** The pending run's live-owner lock, or `refused()` when a live process holds it. */
async function takePendingOwner(
  runId: string,
  refused: () => CancelRefusedError
): Promise<RunLiveOwner> {
  try {
    return await startRunLiveOwner(runId);
  } catch (error) {
    if (error instanceof RunLiveOwnerAlreadyOwnedError) throw refused();
    throw error;
  }
}

/**
 * A pending run has not started its workflow. A process that starts one takes the run's
 * exclusive live-owner lock and, under it, confirms the run is still pending before it
 * prepares a checkout; the engine's claim then fences execution. Cancel takes the same
 * lock around its pending-only write, so either a starter holds it and cancel refuses,
 * or cancel wins and every later starter sees the run cancelled. A start that is waiting
 * for its turn (`start_wait`) is not preparing, so cancel withdraws it without the lock.
 *
 * The lock and endpoint are host-local. A starter on another machine sharing the store
 * holds its own lock there, which this cannot see; that limit is documented, and closing
 * it needs preparation recorded in the shared store (issue 5884).
 *
 * A sub-run takes no lock of its own: the process of the ancestor that executes it
 * claims it. So an endpoint that answers for its executor (`runExecutor`), or one that
 * cannot be ruled out, may start it, and cancel refuses. The run's own endpoint is the lock.
 */
async function cancelPendingRun(
  ctx: OperationContext,
  run: WorkflowRun
): Promise<CancelWorkflowResult> {
  const refuseStarting = (ownerRunId: string): CancelRefusedError =>
    new CancelRefusedError(
      'starting',
      `Run ${run.id} has not started, but a live process is starting ` +
        `${ownerRunId === run.id ? 'it' : `it under run ${ownerRunId}`}. The run was not changed. ` +
        'Cancel it again once it is running, or stop that process.'
    );
  const executor = await probeRunExecutor(ctx, run, { except: run.id });
  if (executor.kind !== 'absent') throw refuseStarting(executor.endpointRunId);

  // A start that waits for its turn records that on its row (admission's waits) and reads its
  // own status when its turn comes: the pending-only write withdraws it, and the claim it would
  // make next finds it cancelled. Only a start still preparing needs the lock.
  const owner =
    readStartWait(run) === undefined
      ? await takePendingOwner(run.id, () => refuseStarting(run.id))
      : undefined;
  let cancelled: boolean;
  try {
    ({ cancelled } = await ctx.store.cancelWorkflowRun(
      run.id,
      { cancel_reason: 'operator' },
      { pendingOnly: true }
    ));
  } finally {
    await owner?.close();
  }
  if (!cancelled) {
    const latest = await ctx.store.getWorkflowRun(run.id);
    if (latest?.status === 'running') {
      throw new CancelRefusedError(
        'starting',
        `Run ${run.id} started while cancel was recording; it was not cancelled. Run cancel again to stop it.`
      );
    }
    throw new CancelRefusedError(
      'not_running',
      `Run ${run.id} is now ${latest?.status ?? 'gone'}; nothing to cancel.`
    );
  }
  await releaseRunScratch(run);
  const cleanupWarnings = await releaseRunResources(ctx, run.id);
  return { kind: 'pending', run, ...(cleanupWarnings.length ? { cleanupWarnings } : {}) };
}

/**
 * Nothing answered at the run's own endpoint. Its executor may still run in a process that
 * published its endpoint for another run of the tree (`runExecutor`): a sub-run inside its
 * root's process, or a parent its finished sub-run's process continues. That executor sees
 * the status change at its next check, and the row that holds the worktree lock and
 * resource slot is not released here. The run's own recorded owner cannot decide this: the
 * executor stamps every run it executes.
 */
async function cancelWithoutOwner(
  ctx: OperationContext,
  run: WorkflowRun,
  owner: Extract<AbandonOwnerOutcome, { kind: 'no_owner_answered' }>
): Promise<CancelWorkflowResult> {
  const executor = await probeRunExecutor(ctx, run, { except: run.id });
  if (executor.kind === 'answers') return cooperativeCancel(ctx, run);
  if (executor.kind === 'unproven')
    throw new CancelRefusedError(
      'not_stopped',
      `Run ${run.id} is executed by the process listening at run ${executor.endpointRunId}, ` +
        `which could not be asked, so it may still be running. The run was not changed. ` +
        unprovenOwnerAdvice(executor.endpointRunId)
    );
  throw new CancelRefusedError(
    'no_owner_answered',
    [
      ...describeAbandonOwner(abandonOwnerFacts(owner)),
      'No live owner answered at any run of its tree that records the same process either.',
      `Cancel has nothing to stop, so run ${run.id} was not changed. ` +
        'If its process is gone, abandon the run to release it.',
    ].join('\n'),
    'abandon'
  );
}

/**
 * Record the run `cancelled` and its unfinished sub-runs with it, as a stop does
 * (`cascadeCancelChildren`): each executor, in this process or another, stops at its next
 * status check. A sub-run is cancelled with its parent because it may be continued apart
 * from it (a durable wait `wake` resumes); cancelling only the parent would leave it running
 * under a run reported cancelled.
 */
async function cooperativeCancel(
  ctx: OperationContext,
  run: WorkflowRun
): Promise<CancelWorkflowResult> {
  const warnings = process.platform !== 'win32' ? await hostCommandWarnings(ctx, run) : [];
  const { cancelled } = await cancelByOperator(ctx, run.id, warnings);
  if (!cancelled) return { kind: 'cooperative', run, cancelled };
  const { failures } = await cascadeCancelChildren(ctx, run.id);
  const cleanupWarnings = [
    ...warnings,
    ...(failures > 0
      ? [
          `${String(failures)} sub-run(s) of run ${run.id} could not be cancelled and may still be running. ` +
            'Check its sub-runs, and cancel or abandon each one still running.',
        ]
      : []),
  ];
  return {
    kind: 'cooperative',
    run,
    cancelled,
    ...(cleanupWarnings.length ? { cleanupWarnings } : {}),
  };
}

async function hostCommandWarnings(ctx: OperationContext, run: WorkflowRun): Promise<string[]> {
  const warnings: string[] = [];
  if (!isContainerRun(run)) {
    // History reads cannot exclude commands admitted before the cancellation commits.
    warnings.push(
      `Run ${run.id} checkout ${JSON.stringify(run.working_path)}: ${COMPLETED_HOST_COMMAND_WARNING} ` +
        'Cooperative cancellation cannot rule out host commands starting during cancellation, ' +
        'including in new descendant runs. Inspect descendant checkouts too.'
    );
  }
  for (const child of await ctx.store.findChildRuns(run.id)) {
    warnings.push(...(await hostCommandWarnings(ctx, child)));
  }
  return warnings;
}
