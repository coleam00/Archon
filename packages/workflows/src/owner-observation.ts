/**
 * Whether a run that needs an owner to move has one: what the attention queue observes
 * before it lists a run as `owner_lost`, or as `owner_elsewhere` when its process ran on
 * another host, where nothing here can prove it gone. Observing never changes a run.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { hostname } from 'node:os';
import { createLogger } from '@archon/paths';
import { runExecutor, type RunExecutorReadStore } from './run-attention-resolution';
import type { AttentionRead } from './schemas/attention-degraded';
import type { AwaitingExecution } from './schemas/start-executor';
import { isRunBlockedOnChild, readChildBlock } from './schemas/child-block';
import { DEFAULT_TOOL_CALL_ATTENTION_MS } from './schemas/run-config';
import { runStopRequest } from './schemas/run-stop-request';
import {
  isTerminalRunStatus,
  runAttention,
  type ExecutionOwnerRecord,
  type WorkflowRun,
} from './schemas/workflow-run';
import type { RunOwnerObservation } from './schemas/workflow-run-listing';

/**
 * The runs that need an owner to move (`IWorkflowStore.listUnfinishedRuns`), what this
 * process observes about a running or paused run's execution owner, and about a pending
 * admitted start's executor (`awaitingExecution`; without it no pending run is listed).
 * A run the store cannot read is reported `run_unreadable`. With `runIds`, only those runs.
 */
export interface OwnerObserver {
  runs(runIds?: readonly string[]): Promise<AttentionRead<WorkflowRun>[]>;
  observe(run: WorkflowRun): Promise<RunOwnerObservation | null>;
  awaitingExecution?(run: WorkflowRun): Promise<AwaitingExecution | null>;
  /** `waitedOnElsewhere` for this host; without it no run is listed as `owner_elsewhere`. */
  elsewhere?(run: WorkflowRun, now: number): Promise<WaitedOnElsewhere | null>;
}

/** What proves a run's owner gone; `start` is set for a pending start no process runs. */
export interface LostOwner {
  start?: { requestId: string; hostId: string };
}

/**
 * How long one owner observation may take before it reads as `unknown`, and how many run at
 * once. A dead owner on this host answers at once (no endpoint); a live one answers within
 * the endpoint's own IPC timeout, twice at most. A busy machine can make a live owner slow,
 * and slow must never read as gone, so an observation past the deadline lists nothing.
 */
export const OWNER_OBSERVATION_DEADLINE_MS = 5_000;
export const OWNER_OBSERVATION_CONCURRENCY = 8;

/** What a settled `withinDeadline` returns when the deadline passed first. */
const EXPIRED = Symbol('expired');

/** `observation`, or `EXPIRED` once `OWNER_OBSERVATION_DEADLINE_MS` passes first. */
async function withinDeadline<T>(observation: Promise<T>): Promise<T | typeof EXPIRED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof EXPIRED>(resolve => {
    timer = setTimeout(() => resolve(EXPIRED), OWNER_OBSERVATION_DEADLINE_MS);
  });
  try {
    return await Promise.race([observation, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function warnObservationFailed(run: WorkflowRun, error: unknown): void {
  createLogger('workflow.attention_queue').warn(
    { err: error as Error, runId: run.id },
    'workflow.owner_observation_failed'
  );
  tellOperator(
    `Whether run ${run.id} has a live process could not be read: ${(error as Error).message}`
  );
}

/**
 * What proves `run`'s owner gone, or null when nothing does: its owner is reachable or
 * unknown, it needs no owner now, or the observation ran past its deadline or failed. One
 * run that cannot be read must not fail the list of the others.
 */
async function lostOwner(observer: OwnerObserver, run: WorkflowRun): Promise<LostOwner | null> {
  if (run.status === 'pending' && run.parent_run_id === null) {
    const before = await withinDeadline(observer.awaitingExecution?.(run) ?? Promise.resolve(null));
    const awaiting = before === EXPIRED ? null : before;
    return awaiting?.state === 'unowned'
      ? { start: { requestId: awaiting.requestId, hostId: awaiting.hostId } }
      : null;
  }
  try {
    return (await withinDeadline(observer.observe(run))) === 'unreachable' ? {} : null;
  } catch (error) {
    warnObservationFailed(run, error);
    return null;
  }
}

/**
 * What this process observes about the owner of each of `runs`, in their order, by the one
 * rule attention, `workflow wait` and `workflow resume` share: `reachable`, `unreachable` or
 * `unknown`; null only where the run needs no owner now. An observation that ran past its
 * deadline or failed reads `unknown`: a read that cannot be made must never read as gone, and
 * must not fail the list of the others.
 */
export function observeRunOwners(
  observer: Pick<OwnerObserver, 'observe'>,
  runs: readonly WorkflowRun[]
): Promise<(RunOwnerObservation | null)[]> {
  return observeEach(runs, async run => {
    try {
      const observed = await withinDeadline(observer.observe(run));
      return observed === EXPIRED ? 'unknown' : observed;
    } catch (error) {
      warnObservationFailed(run, error);
      return 'unknown';
    }
  });
}

/**
 * The lost owner of each of `runs`, in their order; null where nothing proves the owner gone.
 */
export async function observeLostOwners(
  observer: OwnerObserver,
  runs: readonly WorkflowRun[]
): Promise<(LostOwner | null)[]> {
  return observeEach(runs, run => lostOwner(observer, run));
}

/** `observeOne` over `runs`, in their order, `OWNER_OBSERVATION_CONCURRENCY` at a time. */
async function observeEach<T>(
  runs: readonly WorkflowRun[],
  observeOne: (run: WorkflowRun) => Promise<T>
): Promise<T[]> {
  const found: T[] = new Array<T>(runs.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < runs.length; index = next++) {
      const run = runs[index];
      if (run !== undefined) found[index] = await observeOne(run);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(OWNER_OBSERVATION_CONCURRENCY, runs.length) }, worker)
  );
  return found;
}

/**
 * How long the process executing a run may go without saying it is there (`owner_seen_at`)
 * before the run is quiet: several missed writes, so one slow write is not enough.
 */
export const OWNER_QUIET_MS = 5 * 60_000;

/** A running run whose process ran on another host, where this one cannot check it. */
export interface OwnerElsewhere {
  owner: Pick<ExecutionOwnerRecord, 'host' | 'pid'>;
  /** When the process was last seen, by the best sign its build leaves. */
  lastSeenAt: Date;
  lastActivityAt: Date | null;
  /** It was not seen for longer than a healthy process goes. It may still run. */
  quiet: boolean;
}

/** A quiet sub-run's process on another host, and the paused run that waits for the sub-run. */
export interface WaitedOnElsewhere extends OwnerElsewhere {
  parentRunId: string;
}

/**
 * When the process now executing the run last said it is there, or null when it never did. An
 * `owner_seen_at` from before the run's latest start is of an earlier process and says nothing.
 */
function ownSign(run: WorkflowRun): Date | null {
  const seenAt = run.owner_seen_at ?? null;
  return seenAt !== null && seenAt >= latestStart(run) ? seenAt : null;
}

const latestStart = (run: WorkflowRun): Date => run.active_phase_started_at ?? run.started_at;

/**
 * When a running run's process was last seen, and whether that is too long ago. Without a sign
 * of its own (`ownSign`), as an older build leaves a run, the last activity stands in with the longer
 * threshold: activity stops during any long command, so only a long silence means something.
 */
function lastSign(run: WorkflowRun, now: number): Pick<OwnerElsewhere, 'lastSeenAt' | 'quiet'> {
  const seenAt = ownSign(run);
  const [lastSeenAt, quietAfter] =
    seenAt !== null
      ? [seenAt, OWNER_QUIET_MS]
      : [run.last_activity_at ?? latestStart(run), DEFAULT_TOOL_CALL_ATTENTION_MS];
  return { lastSeenAt, quiet: now - lastSeenAt.getTime() > quietAfter };
}

/**
 * The process of the running `run` when it is on another host than this one, else null, also
 * for a run asked to stop, which its `stopping` entry covers. It says what the rows record and
 * decides nothing: whether that process is gone only its own host can tell.
 */
async function ownerElsewhere(
  store: RunExecutorReadStore,
  run: WorkflowRun,
  now: number
): Promise<OwnerElsewhere | null> {
  if (run.status !== 'running' || runStopRequest(run) !== undefined) return null;
  const [owner] = (await runExecutor(store, run)).recordedOwners;
  if (owner === undefined || owner.host === hostname()) return null;
  return {
    owner: { host: owner.host, pid: owner.pid },
    ...lastSign(run, now),
    lastActivityAt: run.last_activity_at,
  };
}

/**
 * `ownerElsewhere` when attention lists `run` for it: it is quiet and a paused parent waits
 * for it, so work has stopped if the process is gone. A run with a stop request has an entry of
 * its own. So has one with a stall, which this replaces (`stallsGiveWay`) only when the process
 * itself went quiet: a live stalled call records no activity either, so without a sign of the
 * process the stall is all that is known. What the row alone answers comes first, so a healthy
 * fan-out costs no reads.
 */
export async function waitedOnElsewhere(
  store: RunExecutorReadStore,
  run: WorkflowRun,
  now: number
): Promise<WaitedOnElsewhere | null> {
  if (run.status !== 'running' || run.parent_run_id === null || !lastSign(run, now).quiet)
    return null;
  const attention = runAttention(run);
  const isStalled = attention?.kind === 'stalled_tool_calls';
  if (attention !== null && !(isStalled && ownSign(run) !== null)) return null;
  const parent = await store.getWorkflowRun(run.parent_run_id);
  if (parent === null || !isRunBlockedOnChild(parent, run.id)) return null;
  const elsewhere = await ownerElsewhere(store, run, now);
  return elsewhere && { ...elsewhere, parentRunId: parent.id };
}

/**
 * What `observer` says of each of `runs` (`waitedOnElsewhere`), in their order. A run whose
 * parents could not be read is logged and reads `unreadable`: it must not fail the others, and
 * nobody may take it as no longer waited on.
 */
export async function observeElsewhere(
  observer: Pick<OwnerObserver, 'elsewhere'>,
  runs: readonly WorkflowRun[],
  now: number
): Promise<(WaitedOnElsewhere | 'unreadable' | null)[]> {
  return observeEach(runs, async run => {
    try {
      return (await observer.elsewhere?.(run, now)) ?? null;
    } catch (error) {
      createLogger('workflow.attention_queue').warn(
        { err: error as Error, runId: run.id },
        'workflow.owner_elsewhere_read_failed'
      );
      tellOperator(
        `Where the process of run ${run.id} is could not be read: ${(error as Error).message}`
      );
      return 'unreadable';
    }
  });
}

/** What is said of a quiet sub-run on another host, as an item and a wait's result carry it. */
export interface ElsewhereFacts {
  /** The sub-run, and the paused run that waits for it. */
  run: { id: string; parentRunId: string };
  owner: OwnerElsewhere['owner'];
  lastSeenAt: string;
  lastActivityAt: string | null;
}

export function elsewhereFacts(run: WorkflowRun, found: WaitedOnElsewhere): ElsewhereFacts {
  return {
    run: { id: run.id, parentRunId: found.parentRunId },
    owner: found.owner,
    lastSeenAt: found.lastSeenAt.toISOString(),
    lastActivityAt: found.lastActivityAt?.toISOString() ?? null,
  };
}

/**
 * The first quiet sub-run on another host (`waitedOnElsewhere`) that `run` stands for: itself,
 * or one below it. Null when there is none.
 */
export async function standsForElsewhere(
  store: RunExecutorReadStore,
  run: WorkflowRun,
  now: number = Date.now()
): Promise<ElsewhereFacts | null> {
  const below = (await unfinishedBelow(store, run)).map(found => found.run);
  for (const candidate of [run, ...below]) {
    const found = await waitedOnElsewhere(store, candidate, now);
    if (found !== null) return elsewhereFacts(candidate, found);
  }
  return null;
}

/** An unfinished sub-run, with its process when that is on another host. */
export interface UnfinishedSubRun {
  run: WorkflowRun;
  parentRunId: string;
  elsewhere: OwnerElsewhere | null;
}

/** The unfinished sub-runs under `run`, each followed by those it waits for itself. */
async function unfinishedBelow(
  store: RunExecutorReadStore,
  run: WorkflowRun
): Promise<Omit<UnfinishedSubRun, 'elsewhere'>[]> {
  const found: Omit<UnfinishedSubRun, 'elsewhere'>[] = [];
  // Stored parent links are not trusted to be acyclic.
  const visited = new Set([run.id]);
  const visit = async (parent: WorkflowRun): Promise<void> => {
    for (const child of await store.findChildRuns(parent.id)) {
      if (visited.has(child.id) || isTerminalRunStatus(child.status)) continue;
      visited.add(child.id);
      found.push({ run: child, parentRunId: parent.id });
      if (readChildBlock(child) !== undefined) await visit(child);
    }
  };
  await visit(run);
  return found;
}

/** The unfinished sub-runs under `run` (`unfinishedBelow`): what a view of the parent names. */
export async function unfinishedSubRuns(
  store: RunExecutorReadStore,
  run: WorkflowRun,
  now: number = Date.now()
): Promise<UnfinishedSubRun[]> {
  const found: UnfinishedSubRun[] = [];
  for (const below of await unfinishedBelow(store, run))
    found.push({ ...below, elsewhere: await ownerElsewhere(store, below.run, now) });
  return found;
}
