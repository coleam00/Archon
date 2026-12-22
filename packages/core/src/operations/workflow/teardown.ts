import { ISOLATION_ENV_ID_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { hostname } from 'node:os';
import { releaseRunScratch } from '@archon/workflows/run-scratch';
import {
  CANCELLATION_NOOP_WORKFLOW_STATUSES,
  isContainerRun,
  isRunBlockedOnChild,
  readExecutionOwner,
  SUBRUN_METADATA_KEYS,
} from '@archon/workflows/schemas/workflow-run';
import type { ExecutionOwnerRecord, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { ReleasedWorktree } from '../../services/cleanup/run-worktree';
import {
  DetachedRunOwnerUnavailableError,
  type DetachedRunStopTarget,
} from '../../services/run-owner-stop';
import { unprovenOwnerAdvice } from '../../services/run-owner-endpoint';
import { z } from 'zod';
import { holdUnconfirmed } from '@archon/workflows/run-hold';
import { describeHold, type Hold } from '@archon/workflows/schemas/hold';
import type { RunStopRequest } from '@archon/workflows/schemas/run-stop-request';
import type { RunActor } from '../run-authorization';
import { getLog, releaseRunResources, type OperationContext } from './context';
import { probeRunExecutor } from './run-executor-probe';

/**
 * Whether a run is a `workflow:` sub-run. Deleting the parent clears `parent_run_id`, but
 * the spawning node's id stays in the metadata, so a child stays a child.
 */
export function isSubrun(run: Pick<WorkflowRun, 'parent_run_id' | 'metadata'>): boolean {
  return (
    run.parent_run_id !== null || Object.hasOwn(run.metadata, SUBRUN_METADATA_KEYS.parentNodeId)
  );
}

/** Maximum parent expansions in the abandon tree walks. */
export const MAX_CASCADE_RUNS = 500;

/**
 * What abandon found at the run's live-owner endpoint before it recorded `cancelled`.
 *
 * `stopped`: an owner answered and its process was stopped. `unconfirmed` names each node
 * process tree, or output holder, the stop could not confirm gone, and `hold` is the run hold
 * set for them.
 * `no_owner_answered`: nothing is listening at the endpoint on this host. Recording
 * `cancelled` is then the operator's explicit call that the run is dead, so the
 * recorded facts travel with the result for every surface to show.
 */
export type AbandonOwnerOutcome =
  | { kind: 'stopped'; pid: number; unconfirmed: string[]; hold?: Hold }
  | {
      kind: 'no_owner_answered';
      /** The connection error that showed nothing answered. */
      detail: string;
      /** Host and pid of the process that last executed the run; absent on older runs. */
      recordedOwner: ExecutionOwnerRecord | undefined;
      lastActivityAt: Date | null;
      /** The host abandon ran on, which is the only host whose endpoint it could ask. */
      thisHost: string;
      /** The user abandon ran as; its endpoint directory is scoped to this uid on POSIX. */
      thisUid: number | undefined;
    };

/**
 * The owner outcome as every surface carries it: `AbandonOwnerOutcome` with the stop's
 * warnings left to the result's own `cleanupWarnings`, and the facts serializable.
 */
export const abandonOwnerSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('stopped'), pid: z.number() }),
  z.object({
    outcome: z.literal('no_owner_answered'),
    /** The connection error that showed nothing answered. */
    detail: z.string(),
    /** The host abandon ran on, the only host whose endpoint it could ask. */
    thisHost: z.string(),
    /** The user abandon ran as; null where the platform has no uid. */
    thisUid: z.number().nullable(),
    /** The process that last executed the run; null on runs that predate owner recording. */
    recordedOwner: z
      .object({ host: z.string(), pid: z.number(), uid: z.number().optional() })
      .nullable(),
    lastActivityAt: z.string().nullable(),
  }),
]);
export type AbandonOwner = z.infer<typeof abandonOwnerSchema>;

export function abandonOwnerFacts(outcome: AbandonOwnerOutcome): AbandonOwner {
  if (outcome.kind === 'stopped') return { outcome: 'stopped', pid: outcome.pid };
  const recorded = outcome.recordedOwner;
  return {
    outcome: 'no_owner_answered',
    detail: outcome.detail,
    thisHost: outcome.thisHost,
    thisUid: outcome.thisUid ?? null,
    recordedOwner: recorded
      ? {
          host: recorded.host,
          pid: recorded.pid,
          ...(recorded.uid === undefined ? {} : { uid: recorded.uid }),
        }
      : null,
    lastActivityAt: outcome.lastActivityAt?.toISOString() ?? null,
  };
}

/**
 * Operator-facing lines describing the owner outcome, shared by cancel's refusal and every
 * abandon surface so none of them words the cross-host warning differently.
 */
export function describeAbandonOwner(owner: AbandonOwner): string[] {
  if (owner.outcome === 'stopped')
    return [`Stopped the run's live owner process (pid ${String(owner.pid)}) first.`];
  const lines = [
    `No live owner answered for this run on this host (${owner.thisHost}; ${owner.detail}).`,
  ];
  const recorded = owner.recordedOwner;
  lines.push(
    recorded
      ? `Recorded owner: host ${recorded.host}, pid ${String(recorded.pid)}.`
      : 'Recorded owner: none (the run predates owner recording).'
  );
  lines.push(`Last activity: ${owner.lastActivityAt ?? 'none recorded'}.`);
  if (recorded && recorded.host !== owner.thisHost) {
    lines.push(
      `The recorded owner is on another host (${recorded.host}). Abandon cannot reach or stop a process there; ` +
        'if it is still running, it keeps running after this run is marked cancelled.'
    );
  } else if (
    recorded?.uid !== undefined &&
    owner.thisUid !== null &&
    recorded.uid !== owner.thisUid
  ) {
    lines.push(
      `The recorded owner ran as another user (uid ${String(recorded.uid)}), and abandon runs as ` +
        `uid ${String(owner.thisUid)}. Abandon can only reach owners running as its own user; ` +
        'if it is still running, it keeps running after this run is marked cancelled.'
    );
  }
  return lines;
}

export interface AbandonWorkflowResult {
  run: WorkflowRun;
  /** Whether this call won the state transition to `cancelled`. */
  cancelled: boolean;
  /**
   * Number of sub-run descendants the cascade failed to cancel (best-effort walk;
   * failures are also logged). Non-zero means part of the tree may still be alive.
   */
  cascadeFailures: number;
  cleanupWarnings?: string[];
  /** Worktrees removed because their run was abandoned; `branchDeleted` says whether its branch went too. */
  releasedWorktrees?: ReleasedWorktree[];
  /**
   * When the abandoned run was itself a `workflow:` sub-run and its parent is
   * paused blocked on it: the parent's run id. Nothing auto-resumes that parent
   * (the hook only fires from inside the child's own execution) — the user should
   * resume it (it reads this sub-run's outcome) or abandon it too.
   */
  blockedParentRunId: string | null;
}

export interface AbandonAttemptResult extends AbandonWorkflowResult {
  /** Descendants asked to stop: they still run, and may write their checkout, until they end. */
  stoppingDescendants: WorkflowRun[];
  cancelledDescendants: WorkflowRun[];
}

/**
 * A live owner that could not be stopped. `next` is `'abandon'` only where `message` advises
 * abandoning the run once its process is confirmed gone; one switch writes both, so they agree.
 */
export interface OwnerNotStopped {
  kind: 'not_stopped';
  message: string;
  next?: 'abandon';
}

function ownerNotStopped(runId: string, error: DetachedRunOwnerUnavailableError): OwnerNotStopped {
  switch (error.reason) {
    case 'not_detached':
      return {
        kind: 'not_stopped',
        message:
          `Run ${runId} is executing in another live Archon process that cannot be stopped from here, ` +
          'because it is not a detached run (a foreground CLI run, or an Archon server). ' +
          'The run was not changed. Stop it from that process: interrupt the foreground command, ' +
          'or cancel the run on the server that executes it.',
      };
    case 'unproven':
      return {
        kind: 'not_stopped',
        message:
          `Run ${runId}'s process could not be reached, and it may still be running ` +
          `(${error.detail}). The run was not changed. ${unprovenOwnerAdvice(runId)}`,
      };
    case 'unreachable':
    case undefined:
      return {
        kind: 'not_stopped',
        message:
          `Could not ask run ${runId}'s owner endpoint whether an owner is live ` +
          `(${error.detail}). The run was not changed. Try again; if the endpoint keeps failing, ` +
          "confirm the run's process is gone before you abandon the run.",
        next: 'abandon',
      };
  }
}

/**
 * Cascade-cancel the `workflow:` sub-run tree under `rootId` (#2121 Phase 2 / D7).
 * A child sub-run shares the parent's conversation and runs in-process, so
 * abandoning the parent walks descendants up to the expansion cap (a child
 * may itself spawn grandchildren). Best-effort — a per-run failure is logged, never
 * thrown, so the parent abandon always succeeds; the failure COUNT is returned so
 * callers can tell the user part of the tree may still be alive. A running descendant is
 * asked to stop (`requestRunStop`) and its executor records its cancel; the others are
 * cancelled here. With `abandoning`, so is a running descendant whose executor is gone: the
 * operator called the whole tree dead, and nothing would carry out the request.
 */
export async function cascadeCancelChildren(
  ctx: OperationContext,
  rootId: string,
  stop: RunStopRequest,
  { abandoning }: { abandoning: boolean }
): Promise<{
  failures: number;
  /** Asked to stop: their executors still run them and record them cancelled. */
  stoppingRuns: WorkflowRun[];
  cancelledRuns: WorkflowRun[];
  cancelledDescendants: WorkflowRun[];
}> {
  const queue: string[] = [rootId];
  const seen = new Set<string>([rootId]);
  let processed = 0;
  const stoppingRuns: WorkflowRun[] = [];
  const cancelledRuns: WorkflowRun[] = [];
  const cancelledDescendants: WorkflowRun[] = [];
  let failures = 0;
  while (queue.length > 0 && processed < MAX_CASCADE_RUNS) {
    const parentId = queue.shift();
    if (parentId === undefined) break;
    processed++;
    let children: WorkflowRun[];
    try {
      children = await ctx.store.findChildRuns(parentId);
    } catch (err) {
      getLog().warn({ err, parentId }, 'operations.workflow_abandon_cascade_lookup_failed');
      failures++;
      continue;
    }
    const batch = await cancelUnseenChildren(ctx, children, seen, queue, stop, abandoning);
    stoppingRuns.push(...batch.stopping);
    cancelledRuns.push(...batch.cancelled);
    cancelledDescendants.push(...batch.cancelledDescendants);
    failures += batch.failures;
  }
  // Queued runs were already considered for cancellation; only their children
  // remain unvisited. Probe after cancellation so a wide leaf level is all-clear.
  if (queue.length > 0) {
    try {
      const { total } = await ctx.store.listWorkflowRuns({
        parentRunIds: queue,
        excludeLeafStatuses: [...CANCELLATION_NOOP_WORKFLOW_STATUSES],
        limit: 0,
      });
      if (total > 0) {
        getLog().warn(
          { rootId, cap: MAX_CASCADE_RUNS, unreached: total, pendingParents: queue.length },
          'operations.workflow_abandon_cascade_truncated'
        );
        failures += total;
      }
    } catch (err) {
      getLog().warn(
        { err, rootId, pendingParents: queue.length },
        'operations.workflow_abandon_cascade_lookup_failed'
      );
      failures++;
    }
  }
  return { failures, stoppingRuns, cancelledRuns, cancelledDescendants };
}

/** Cancel each child not yet seen and queue it for the walk, terminal or not. */
async function cancelUnseenChildren(
  ctx: OperationContext,
  children: readonly WorkflowRun[],
  seen: Set<string>,
  queue: string[],
  stop: RunStopRequest,
  abandoning: boolean
): Promise<{
  stopping: WorkflowRun[];
  cancelled: WorkflowRun[];
  cancelledDescendants: WorkflowRun[];
  failures: number;
}> {
  const stopping: WorkflowRun[] = [];
  const cancelled: WorkflowRun[] = [];
  const cancelledDescendants: WorkflowRun[] = [];
  let failures = 0;
  for (const child of children) {
    if (seen.has(child.id)) continue;
    seen.add(child.id);
    queue.push(child.id); // traverse deeper even under an already-terminal child
    if (child.status === 'cancelled') {
      cancelledDescendants.push(child);
      continue;
    }
    if (CANCELLATION_NOOP_WORKFLOW_STATUSES.includes(child.status)) continue;
    const outcome = await cancelCascadeChild(ctx, child, stop, abandoning);
    if (outcome.kind === 'cancelled') {
      cancelledDescendants.push(outcome.run);
      if (outcome.won) cancelled.push(outcome.run);
    } else if (outcome.kind === 'stopping') stopping.push(child);
    else if (outcome.kind === 'failed') failures++;
  }
  return { stopping, cancelled, cancelledDescendants, failures };
}

/**
 * Cancel one cascade child. A lost cancel whose re-read shows the child already
 * settled (completed or cancelled meanwhile) is not a failure.
 */
async function cancelCascadeChild(
  ctx: OperationContext,
  child: WorkflowRun,
  stop: RunStopRequest,
  abandoning: boolean
): Promise<
  | { kind: 'cancelled'; run: WorkflowRun; won: boolean }
  | { kind: 'completed' | 'failed' | 'stopping' }
> {
  const childId = child.id;
  try {
    // Only its executor knows when a running run's nodes have stopped, so it records the end.
    const executed =
      child.status === 'running' &&
      !(abandoning && (await probeRunExecutor(ctx, child)).kind === 'absent');
    if (executed && (await ctx.store.requestRunStop(childId, stop)) !== undefined)
      return { kind: 'stopping' };
    const result = await cancelByOperator(ctx, childId);
    if (result.cancelled) return { kind: 'cancelled', run: child, won: true };
    const current = await ctx.store.getWorkflowRun(childId);
    if (current?.status === 'cancelled') return { kind: 'cancelled', run: current, won: false };
    if (current && CANCELLATION_NOOP_WORKFLOW_STATUSES.includes(current.status))
      return { kind: 'completed' };
    getLog().warn({ childId }, 'operations.workflow_abandon_cascade_cancel_failed');
  } catch (err) {
    getLog().warn({ err, childId }, 'operations.workflow_abandon_cascade_cancel_failed');
  }
  return { kind: 'failed' };
}

/**
 * If `run` is a `workflow:` sub-run whose PARENT is currently paused blocked on it —
 * a 1:1 child, or one of the children a fan-out waits on — return the parent's run
 * id. Abandoning the child strands that parent (nothing re-fires the auto-resume hook
 * for a terminal-via-abandon child), so callers must tell the user to resume it (it
 * reads this child's outcome) or abandon the parent too.
 * Best-effort: lookup failures are logged and read as "no blocked parent".
 */
export async function findParentBlockedOn(
  ctx: OperationContext,
  run: WorkflowRun
): Promise<string | null> {
  if (!run.parent_run_id) return null;
  try {
    const parent = await ctx.store.getWorkflowRun(run.parent_run_id);
    // Shared invariant (isRunBlockedOnChild, over readChildBlock) — the same reader the
    // auto-resume hook uses, so the two can't drift.
    if (parent && isRunBlockedOnChild(parent, run.id)) return parent.id;
    return null;
  } catch (err) {
    getLog().warn(
      { err, runId: run.id, parentRunId: run.parent_run_id },
      'operations.workflow_abandon_parent_lookup_failed'
    );
    return null;
  }
}

/** Reclaim a container owned by a run this process successfully cancelled. */
export async function reclaimCancelledRunContainer(
  ctx: OperationContext,
  run: WorkflowRun
): Promise<string[]> {
  if (!isContainerRun(run) || typeof run.metadata?.[ISOLATION_ENV_ID_METADATA_KEY] !== 'string') {
    return [];
  }
  try {
    await ctx.reclaimContainerEnv(
      run.metadata[ISOLATION_ENV_ID_METADATA_KEY],
      ctx.hostStore.isolation
    );
  } catch (err) {
    getLog().warn({ err, runId: run.id }, 'operations.workflow_abandon_container_reclaim_failed');
    return [
      `Could not reclaim container environment ${run.metadata[ISOLATION_ENV_ID_METADATA_KEY]} for run ${run.id}; resources may remain allocated. Inspect the managed containers before retrying cleanup.`,
    ];
  }
  return [];
}

/**
 * Record the run `cancelled` by its operator, with its unfinished sub-runs. When the stop of
 * its owner left process trees unconfirmed, the run is already held (`stopLiveOwner`), so its
 * slots and checkout stay occupied and nothing of the run tree's scratch or resources is
 * released (`nothingCanWrite`): its commands may still write there. A sub-run another live
 * process executes is asked to stop instead (`cascadeCancelChildren`). It works on the run's
 * slots and may use its checkout, so the run is held for it before it is recorded.
 */
export async function cancelRunAndCleanup(
  ctx: OperationContext,
  run: WorkflowRun,
  owner: AbandonOwnerOutcome,
  actor: RunActor
): Promise<AbandonAttemptResult> {
  const hold = await holdUnconfirmed(ctx.store, run, await executedSubruns(ctx, run.id));
  let cancelled: boolean;
  try {
    ({ cancelled } = await cancelByOperator(
      ctx,
      run.id,
      owner.kind === 'stopped' ? owner.unconfirmed : []
    ));
  } catch (error) {
    const err = error as Error;
    getLog().error(
      { err, errorType: err.constructor.name, runId: run.id },
      'operations.workflow_abandon_failed'
    );
    throw new Error(`Failed to abandon workflow run ${run.id}: ${err.message}`);
  }

  const imageWarnings: string[] = [];
  let cascadeFailures = 0;
  let cancelledDescendants: WorkflowRun[] = [];
  let stoppingDescendants: WorkflowRun[] = [];
  if (cancelled) {
    const cascade = await cascadeCancelChildren(ctx, run.id, operatorStopRequest(actor), {
      abandoning: true,
    });
    cascadeFailures = cascade.failures;
    stoppingDescendants = cascade.stoppingRuns;
    cancelledDescendants = cascade.cancelledDescendants;
    for (const child of cascade.cancelledRuns) {
      await releaseRunScratch(ctx.store, child);
      imageWarnings.push(...(await releaseRunResources(ctx, child.id)));
    }
  }
  const blockedParentRunId = cancelled ? await findParentBlockedOn(ctx, run) : null;

  // Reclaim only when our cancel won the CAS. A miss means another lifecycle
  // owner now controls the run and its environment.
  const cleanupWarnings = [
    ...imageWarnings,
    ...(hold ? [`Set ${describeHold(hold)}`] : holdLines(owner)),
    ...stoppingDescendants.map(
      ({ id }) =>
        `Sub-run ${id} is still executed by its own process. It was asked to stop, and is recorded cancelled once its nodes have stopped.`
    ),
    ...(cancelled ? await reclaimCancelledRunContainer(ctx, run) : []),
  ];
  return {
    run,
    cancelled,
    cancelledDescendants,
    stoppingDescendants,
    cascadeFailures,
    blockedParentRunId,
    ...(cleanupWarnings.length > 0 ? { cleanupWarnings } : {}),
  };
}

/** One line per running sub-run under `rootId` that a process still executes, or may. */
async function executedSubruns(ctx: OperationContext, rootId: string): Promise<string[]> {
  const lines: string[] = [];
  const ids = new Set([rootId]);
  let expanded = 0;
  for (const id of ids) {
    if (expanded++ === MAX_CASCADE_RUNS) break;
    // An unreadable level is reported by the cascade, which counts it as a failure.
    const children = await ctx.store.findChildRuns(id).catch((): WorkflowRun[] => []);
    for (const child of children) {
      if (ids.has(child.id)) continue;
      ids.add(child.id);
      if (child.status !== 'running') continue;
      const executor = await probeRunExecutor(ctx, child).catch(() => undefined);
      if (executor?.kind !== 'absent')
        lines.push(`sub-run ${child.id}, which its own process still executes`);
    }
  }
  return lines;
}

/** The hold the owner's stop set, as a cleanup warning names it. */
export function holdLines(owner: AbandonOwnerOutcome): string[] {
  return owner.kind === 'stopped' && owner.hold ? [`Set ${describeHold(owner.hold)}`] : [];
}

/**
 * Stop the run's live owner through the shared stop path, or report that none answered. A
 * process tree the stop could not confirm gone holds the run here, before any caller records
 * it ended or releases what it used.
 * `not_stopped` means an owner answered but could not be stopped, or the endpoint could
 * not be asked; nothing about the run has changed. Cancel and abandon each translate it
 * into their own error; cancel carries its `next`.
 */
export async function stopLiveOwner(
  ctx: OperationContext,
  run: WorkflowRun
): Promise<AbandonOwnerOutcome | OwnerNotStopped> {
  let target: DetachedRunStopTarget;
  try {
    target = await ctx.requestDetachedRunStop(run.id);
  } catch (error) {
    if (!(error instanceof DetachedRunOwnerUnavailableError)) throw error;
    if (error.reason === 'unreachable') {
      return {
        kind: 'no_owner_answered',
        detail: error.detail,
        recordedOwner: readExecutionOwner(run.metadata),
        lastActivityAt: run.last_activity_at,
        thisHost: hostname(),
        thisUid: process.getuid?.(),
      };
    }
    return ownerNotStopped(run.id, error);
  }
  let unconfirmed: string[];
  try {
    unconfirmed = (await target.stop()).warnings;
  } catch (error) {
    return {
      kind: 'not_stopped',
      message:
        `Could not stop the live owner of run ${run.id} (pid ${String(target.pid)}): ` +
        `${(error as Error).message}. The run was not changed. Try again. If it fails again, ` +
        "check that the run's owner and the processes it started are still this run's before you act on them.",
    };
  }
  const hold = await holdUnconfirmed(ctx.store, run, unconfirmed);
  return { kind: 'stopped', pid: target.pid, unconfirmed, ...(hold ? { hold } : {}) };
}

/** The top of `runId`'s `parent_run_id` chain; undefined when no ancestor row remains. */
export async function rootRunIdOf(
  ctx: OperationContext,
  runId: string
): Promise<string | undefined> {
  return (await ctx.store.getRunAncestry(runId)).at(-1)?.id;
}

/** Every cancel and abandon here is an operator's request, whichever surface sent it. */
export function cancelByOperator(
  ctx: OperationContext,
  runId: string,
  warnings: string[] = []
): Promise<{ cancelled: boolean }> {
  return ctx.store.cancelWorkflowRun(runId, {
    cancel_reason: 'operator',
    ...(warnings.length ? { reason: warnings.join('\n'), warnings } : {}),
  });
}

/** The stop request an operator's cancel or abandon leaves on a run its executor must end. */
export function operatorStopRequest(actor: RunActor): RunStopRequest {
  return { at: new Date().toISOString(), by: actorName(actor), reason: 'operator' };
}

/** Who a stop request records as asking: a user's id, or the name an operator declared. */
function actorName(actor: RunActor): string | null {
  if (actor.kind === 'user') return actor.userId;
  return actor.kind === 'operator' ? (actor.declared ?? null) : null;
}

export async function recordAbandoned(
  ctx: OperationContext,
  run: WorkflowRun,
  owner: AbandonOwnerOutcome,
  actor: RunActor
): Promise<AbandonWorkflowResult> {
  const result = await cancelRunAndCleanup(ctx, run, owner, actor);
  return {
    run: result.run,
    cancelled: result.cancelled,
    cascadeFailures: result.cascadeFailures,
    blockedParentRunId: result.blockedParentRunId,
    ...(result.cleanupWarnings ? { cleanupWarnings: result.cleanupWarnings } : {}),
  };
}
