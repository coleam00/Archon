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
import { executorRefusal, probeRunExecutor } from './run-executor-probe';

/**
 * Whether a run is a `workflow:` sub-run. Deleting the parent clears `parent_run_id`, but
 * the spawning node's id stays in the metadata, so a child stays a child.
 */
export function isSubrun(run: Pick<WorkflowRun, 'parent_run_id' | 'metadata'>): boolean {
  return (
    run.parent_run_id !== null || Object.hasOwn(run.metadata, SUBRUN_METADATA_KEYS.parentNodeId)
  );
}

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
      /** Set when a sub-run of the run is held: it works on the run's slots. */
      hold?: Hold;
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
   * Number of sub-run descendants that could not be recorded cancelled (best-effort;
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
 * Ask the executors of `root`'s unfinished sub-runs to stop them. Whether a sub-run is live is
 * asked of its process, never of its status: a gate pauses its row while the nodes beside it
 * still run. One that is not running and has no executor is recorded cancelled here. A running
 * one with no executor keeps the request: only abandon calls it dead. Best-effort: a sub-run
 * that could not be asked, and a run whose sub-runs could not be read, is logged and counted.
 */
export async function requestSubrunStops(
  ctx: OperationContext,
  root: WorkflowRun,
  stop: RunStopRequest
): Promise<{ failures: number }> {
  const { runs, unread } = await collectRunTree(ctx, root);
  let failures = unread.length;
  for (const child of unfinishedSubruns(root, runs)) {
    try {
      const idle =
        child.status !== 'running' && (await probeRunExecutor(ctx, child)).kind === 'absent';
      if (!idle && (await ctx.store.requestRunStop(child.id, stop)) !== undefined) continue;
    } catch (err) {
      getLog().warn({ err, childId: child.id }, 'operations.workflow_subrun_stop_request_failed');
      failures++;
      continue;
    }
    // Idle, or the request was not taken: the row is pending or failed, so no node of it runs.
    if ((await recordSubrunCancelled(ctx, child)).kind === 'failed') failures++;
  }
  return { failures };
}

/**
 * Record one stopped sub-run `cancelled`. A lost cancel whose re-read shows the child already
 * settled (completed or cancelled meanwhile) is not a failure.
 */
async function recordSubrunCancelled(
  ctx: OperationContext,
  child: WorkflowRun
): Promise<
  { kind: 'cancelled'; run: WorkflowRun; won: boolean } | { kind: 'completed' | 'failed' }
> {
  const childId = child.id;
  try {
    if ((await cancelByOperator(ctx, childId)).cancelled)
      return { kind: 'cancelled', run: child, won: true };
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
 * Record the run `cancelled` by its operator, with its unfinished sub-runs. The caller has
 * stopped the owners of all of them (`stopRunTree`): when that left process trees unconfirmed
 * the runs are already held, so their slots and checkout stay occupied and nothing of the run
 * tree's scratch or resources is released (`nothingCanWrite`): its commands may still write
 * there. A run already cancelled has only its sub-runs left to record.
 */
export async function cancelRunAndCleanup(
  ctx: OperationContext,
  run: WorkflowRun,
  { owner, runs }: StoppedRunTree
): Promise<AbandonAttemptResult> {
  const alreadyCancelled = run.status === 'cancelled';
  let cancelled = false;
  try {
    if (!alreadyCancelled)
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

  const cascade =
    cancelled || alreadyCancelled
      ? await recordSubrunsCancelled(ctx, run, runs)
      : { failures: 0, cancelledDescendants: [], warnings: [] };
  const blockedParentRunId = cancelled ? await findParentBlockedOn(ctx, run) : null;

  // Reclaim only when our cancel won the CAS. A miss means another lifecycle
  // owner now controls the run and its environment.
  const cleanupWarnings = [
    ...cascade.warnings,
    ...holdLines(owner),
    ...(cancelled ? await reclaimCancelledRunContainer(ctx, run) : []),
  ];
  return {
    run,
    cancelled,
    cancelledDescendants: cascade.cancelledDescendants,
    cascadeFailures: cascade.failures,
    blockedParentRunId,
    ...(cleanupWarnings.length > 0 ? { cleanupWarnings } : {}),
  };
}

/** Record the stopped sub-runs of `root` cancelled, and release what each of them used. */
async function recordSubrunsCancelled(
  ctx: OperationContext,
  root: WorkflowRun,
  runs: readonly WorkflowRun[]
): Promise<{ failures: number; cancelledDescendants: WorkflowRun[]; warnings: string[] }> {
  const cancelledDescendants = runs.filter(row => row.id !== root.id && row.status === 'cancelled');
  const warnings: string[] = [];
  let failures = 0;
  for (const child of unfinishedSubruns(root, runs)) {
    const outcome = await recordSubrunCancelled(ctx, child);
    if (outcome.kind === 'failed') failures++;
    if (outcome.kind !== 'cancelled') continue;
    cancelledDescendants.push(outcome.run);
    if (!outcome.won) continue;
    await releaseRunScratch(ctx.store, child);
    warnings.push(...(await releaseRunResources(ctx, child.id)));
  }
  return { failures, cancelledDescendants, warnings };
}

/** The hold the stop set, as a cleanup warning names it. */
export function holdLines(owner: AbandonOwnerOutcome): string[] {
  return owner.hold ? [`Set ${describeHold(owner.hold)}`] : [];
}

/** What a run's own endpoint said to a stop: a lease that has stopped nothing yet, or no owner. */
type OwnerLease =
  | { kind: 'leased'; target: DetachedRunStopTarget }
  | Extract<AbandonOwnerOutcome, { kind: 'no_owner_answered' }>;

async function leaseOwner(
  ctx: OperationContext,
  run: WorkflowRun
): Promise<OwnerLease | OwnerNotStopped> {
  try {
    return { kind: 'leased', target: await ctx.requestDetachedRunStop(run.id) };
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
}

/** Stop the owner `target` leases. What it left is not held yet: the caller does that. */
async function stopLeasedOwner(
  run: WorkflowRun,
  target: DetachedRunStopTarget
): Promise<Extract<AbandonOwnerOutcome, { kind: 'stopped' }> | OwnerNotStopped> {
  try {
    const { warnings } = await target.stop();
    return { kind: 'stopped', pid: target.pid, unconfirmed: warnings };
  } catch (error) {
    return {
      kind: 'not_stopped',
      message:
        `Could not stop the live owner of run ${run.id} (pid ${String(target.pid)}): ` +
        `${(error as Error).message}. The run was not changed. Try again. If it fails again, ` +
        "check that the run's owner and the processes it started are still this run's before you act on them.",
    };
  }
}

/** Hold `run` for what stopping its owner could not confirm gone, before anyone records it. */
async function withHold(
  ctx: OperationContext,
  run: WorkflowRun,
  outcome: AbandonOwnerOutcome
): Promise<AbandonOwnerOutcome> {
  const hold = await holdUnconfirmed(
    ctx.store,
    run,
    outcome.kind === 'stopped' ? outcome.unconfirmed : []
  );
  return hold ? { ...outcome, hold } : outcome;
}

/**
 * Stop the run's live owner through the shared stop path, or report that none answered. A
 * process tree the stop could not confirm gone holds the run here, before any caller records
 * it ended or releases what it used.
 * `not_stopped` means an owner answered but could not be stopped, or the endpoint could
 * not be asked; nothing about the run has changed.
 */
export async function stopLiveOwner(
  ctx: OperationContext,
  run: WorkflowRun
): Promise<AbandonOwnerOutcome | OwnerNotStopped> {
  const lease = await leaseOwner(ctx, run);
  if (lease.kind !== 'leased') return lease;
  const outcome = await stopLeasedOwner(run, lease.target);
  return outcome.kind === 'stopped' ? withHold(ctx, run, outcome) : outcome;
}

/** A stopped run tree: every live owner is stopped, and its run held if that is unconfirmed. */
export interface StoppedRunTree {
  kind: 'tree_stopped';
  /** Every run of the tree, the root first, as read before the stop. */
  runs: readonly WorkflowRun[];
  owner: AbandonOwnerOutcome;
  /** What each run of the tree that was asked answered, by run id; the root's is `owner`. */
  outcomes: ReadonlyMap<string, AbandonOwnerOutcome>;
}

/**
 * Stop the live owners of `root` and of every unfinished sub-run under it, whatever their rows
 * say: a paused run may still be executed. Nothing is stopped until every one of them gave a
 * lease or was proven gone, so a refusal changes nothing; and nothing is recorded here, so the
 * caller records the tree only once all of it has stopped. A sub-run that cannot be stopped or
 * proven gone from here refuses the whole tree and is named with the command to run on it.
 * `onOwnerless` runs when no owner answered for the root, before its sub-runs are asked: it
 * throws to refuse, returns a result that ends the call, or undefined to stop the sub-runs.
 */
export async function stopRunTree<R = never>(
  ctx: OperationContext,
  root: WorkflowRun,
  onOwnerless: (
    owner: Extract<AbandonOwnerOutcome, { kind: 'no_owner_answered' }>
  ) => Promise<R | undefined>
): Promise<StoppedRunTree | OwnerNotStopped | R> {
  const leases: OwnerLeases = new Map();
  let runs: readonly WorkflowRun[] | undefined;
  try {
    const lease = await leaseOwner(ctx, root);
    if (lease.kind === 'not_stopped') return lease;
    const ended = lease.kind === 'leased' ? undefined : await onOwnerless(lease);
    if (ended !== undefined) return ended;
    leases.set(root.id, { run: root, lease });
    const subruns = await leaseSubruns(ctx, root, leases);
    if (subruns.kind === 'not_stopped') return subruns;
    ({ runs } = subruns);
  } finally {
    // Refused or failed before every one answered: let each owner go on.
    if (runs === undefined)
      for (const { lease } of leases.values()) if (lease.kind === 'leased') lease.target.release();
  }
  const outcomes = await stopLeasedOwners(ctx, root, leases);
  if (!(outcomes instanceof Map)) return outcomes;
  const owner = outcomes.get(root.id);
  if (owner === undefined) throw new Error(`The stop of run ${root.id} has no outcome`);
  return { kind: 'tree_stopped', runs, owner, outcomes };
}

/** What each run of a tree answered to a stop, by run id, the root first. */
type OwnerLeases = Map<string, { run: WorkflowRun; lease: OwnerLease }>;

/** Add a lease, or the proof that nobody owns it, for every unfinished sub-run of `root`. */
async function leaseSubruns(
  ctx: OperationContext,
  root: WorkflowRun,
  leases: OwnerLeases
): Promise<{ kind: 'leased'; runs: readonly WorkflowRun[] } | OwnerNotStopped> {
  const { runs, unread } = await collectRunTree(ctx, root);
  if (unread[0] !== undefined) return unreadSubruns(root, unread[0]);
  const ownerless: WorkflowRun[] = [];
  for (const run of unfinishedSubruns(root, runs)) {
    const lease = await leaseOwner(ctx, run);
    if (lease.kind === 'not_stopped') return subrunNotStopped(root, run, lease.message);
    if (lease.kind === 'no_owner_answered') ownerless.push(run);
    leases.set(run.id, { run, lease });
  }
  const asked = new Set(leases.keys());
  for (const run of ownerless) {
    const executor = await probeRunExecutor(ctx, run, { except: asked });
    if (executor.kind !== 'absent')
      return subrunNotStopped(root, run, executorRefusal(run, executor));
  }
  return { kind: 'leased', runs };
}

/** Stop every leased owner, and hold each run for what its stop could not confirm gone. */
async function stopLeasedOwners(
  ctx: OperationContext,
  root: WorkflowRun,
  leases: OwnerLeases
): Promise<Map<string, AbandonOwnerOutcome> | OwnerNotStopped> {
  const stopped = await Promise.all(
    [...leases.values()].map(async ({ run, lease }) => ({
      run,
      outcome: lease.kind === 'leased' ? await stopLeasedOwner(run, lease.target) : lease,
    }))
  );
  // Deepest first, so a held sub-run holds the runs above it: they are admitted to its slots.
  const outcomes = new Map<string, AbandonOwnerOutcome>();
  let refusal: OwnerNotStopped | undefined;
  for (const { run, outcome } of stopped.reverse()) {
    if (outcome.kind === 'not_stopped')
      refusal = run.id === root.id ? outcome : subrunNotStopped(root, run, outcome.message);
    else outcomes.set(run.id, await withHold(ctx, run, outcome));
  }
  return refusal ?? outcomes;
}

/** The sub-runs of `runs` a stop of `root` ends too. */
function unfinishedSubruns(root: WorkflowRun, runs: readonly WorkflowRun[]): WorkflowRun[] {
  return runs.filter(
    run => run.id !== root.id && !CANCELLATION_NOOP_WORKFLOW_STATUSES.includes(run.status)
  );
}

/**
 * Cancel each unfinished sub-run of `root` that a process of its own executes, as cancelling
 * that sub-run directly does. It works on `root`'s slots, so this comes before `root` is asked
 * to stop. The others stop with `root`'s executor (`requestSubrunStops`).
 */
export async function cancelDetachedSubruns(
  ctx: OperationContext,
  root: WorkflowRun
): Promise<WorkflowRun[]> {
  const cancelled: WorkflowRun[] = [];
  for (const run of unfinishedSubruns(root, (await collectRunTree(ctx, root)).runs).reverse()) {
    const owner = await stopLiveOwner(ctx, run);
    if (owner.kind !== 'stopped') continue;
    if (!(await cancelByOperator(ctx, run.id, owner.unconfirmed)).cancelled) continue;
    cancelled.push(run);
    await releaseRunScratch(ctx.store, run);
    await releaseRunResources(ctx, run.id);
  }
  return cancelled;
}

/** The refusal of a stop of `root` for its sub-run `run`, with the command that ends that one. */
function subrunNotStopped(root: WorkflowRun, run: WorkflowRun, why: string): OwnerNotStopped {
  return {
    kind: 'not_stopped',
    message:
      `Run ${root.id} was not changed, because its sub-run ${run.id} (${run.status}) could not be ` +
      `stopped from here. ${why} Once sub-run ${run.id} has stopped, end it with ` +
      `archon workflow abandon --run ${run.id}, then try run ${root.id} again.`,
  };
}

function unreadSubruns(root: WorkflowRun, unread: string): OwnerNotStopped {
  return {
    kind: 'not_stopped',
    message:
      `Run ${root.id} was not changed, because the sub-runs of run ${unread} could not be read, ` +
      `so they could not be stopped. Try again. If that fails again, run ` +
      `archon workflow abandon --run ${unread} first.`,
  };
}

/**
 * `root` and every run under it, parents before children. `unread` names each run whose
 * sub-runs could not be read.
 */
export async function collectRunTree(
  ctx: OperationContext,
  root: WorkflowRun
): Promise<{ runs: WorkflowRun[]; unread: string[] }> {
  const runs = [root];
  const seen = new Set([root.id]);
  const unread: string[] = [];
  // Grows while it is walked.
  for (const run of runs) {
    try {
      for (const child of await ctx.store.findChildRuns(run.id)) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        runs.push(child);
      }
    } catch (err) {
      getLog().warn({ err, runId: run.id }, 'operations.workflow_run_tree_lookup_failed');
      unread.push(run.id);
    }
  }
  return { runs, unread };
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

/** The stop request an operator's cancel leaves on a run its executor must end. */
export function operatorStopRequest(actor: RunActor): RunStopRequest {
  return { at: new Date().toISOString(), by: actorName(actor) };
}

/** Who a stop request records as asking: a user's id, or the name an operator declared. */
function actorName(actor: RunActor): string | null {
  if (actor.kind === 'user') return actor.userId;
  return actor.kind === 'operator' ? (actor.declared ?? null) : null;
}

export async function recordAbandoned(
  ctx: OperationContext,
  run: WorkflowRun,
  tree: StoppedRunTree
): Promise<AbandonWorkflowResult> {
  const result = await cancelRunAndCleanup(ctx, run, tree);
  return {
    run: result.run,
    cancelled: result.cancelled,
    cascadeFailures: result.cascadeFailures,
    blockedParentRunId: result.blockedParentRunId,
    ...(result.cleanupWarnings ? { cleanupWarnings: result.cleanupWarnings } : {}),
  };
}
