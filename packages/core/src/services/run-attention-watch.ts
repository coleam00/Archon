/**
 * Wait until one run needs someone.
 *
 * The durable row is always the answer. Database notifications and the local owner
 * endpoint only wake a re-read or prove that active execution no longer has a process.
 * This service never mutates run lifecycle state.
 */
import { createLogger } from '@archon/paths';
import { isPidProvablyGone } from '@archon/paths/process-owner';
import type { StartExecutorObservation } from '@archon/workflows/schemas/start-executor';
import {
  isLiveRunStatus,
  isTerminalRunStatus,
  readStartExecutor,
  TOOL_CALL_ATTENTION_METADATA_KEY,
  type ExecutionOwnerRecord,
  type LiveRunStatus,
  type StartExecutorRecord,
  type RunAttention,
  type WorkflowRun,
  type WorkflowRunStatus,
} from '@archon/workflows/schemas/workflow-run';
import {
  isOwnerEndpointLocal,
  needsOwnProcess,
  resolveRunAttention,
  runExecutor,
  runNeedingProcess,
  type RunAttentionReadStore,
  type RunExecutorReadStore,
  type RunResolution,
} from '@archon/workflows/run-attention-resolution';
import { ownerLostRun, type OwnerLostRun } from '@archon/workflows/owner-lost-text';
import { runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import { standsForElsewhere, type ElsewhereFacts } from '@archon/workflows/owner-observation';
import { executionClaim, type IWorkflowStore } from '@archon/workflows/store';
import type { RunOwnerLossWatch } from '@archon/workflows/attention-watch';

import {
  isRunOwnedByThisProcess,
  watchRunLiveOwner,
  type RunLiveOwnerWatch,
  type RunLiveOwnerWatchEvent,
  type RunLiveOwnerWatchResult,
} from './run-live-owner';
import { DETACHED_RUN_STOP_HANDOFF_GRACE_MS } from './run-stop-bounds';
import type { RunOwnerObservation } from '../schemas/workflow-run';

export type { RunExecutorReadStore };

/** What a wait reads, and the store's attention signal when it has one. */
export type RunAttentionWaitStore = RunExecutorReadStore &
  Pick<IWorkflowStore, 'subscribeAttention'>;

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('run-attention');
  return cachedLog;
}

/** How often a wait re-reads its run when the store has no attention signal to wake it. */
export const DEFAULT_ATTENTION_POLL_INTERVAL_MS = 1000;

export type RunWaitResult =
  | { kind: 'attention'; attention: RunAttention }
  | {
      kind: 'owner_lost';
      runId: string;
      observedStatus: LiveRunStatus;
      /** The run to move on (`lostRunOf`), for the text only: `workflow wait --json` leaves it out. */
      lost: OwnerLostRun;
    }
  /** It stands for a sub-run on another host whose process went quiet, as attention lists it. */
  | {
      kind: 'owner_elsewhere';
      runId: string;
      observedStatus: WorkflowRunStatus;
      elsewhere: ElsewhereFacts;
    }
  | { kind: 'deadline'; runId: string; observedStatus: WorkflowRunStatus }
  | { kind: 'aborted'; runId: string }
  | { kind: 'not_found'; runId: string };

export interface RunAttentionWaitOptions {
  /** Stop waiting when this aborts. The run row is left untouched. */
  signal?: AbortSignal;
  /** Give up after this long. Omitted means wait until the run says something. */
  deadlineMs?: number;
  /**
   * The re-read cadence for a store with no attention signal. Defaults to
   * `DEFAULT_ATTENTION_POLL_INTERVAL_MS`. With a signal, a wait re-reads only when it moves,
   * when its owner's endpoint reports, when a stop handoff's grace ends, or at the deadline:
   * an owner no watch observes is found by the host's attention observer, which moves it.
   */
  pollIntervalMs?: number;
  /**
   * Called once after the required durable and live watches are attached. `ownerLiveness`
   * is set when the run needs an owner whose endpoint this host and user cannot reach, so
   * the wait watches only the durable row.
   */
  onAttached?: (
    observedStatus: WorkflowRunStatus,
    ownerLiveness?: UnknownOwnerLiveness
  ) => void | Promise<void>;
}

export interface UnknownOwnerLiveness {
  kind: 'unknown';
  /** The run's `execution_owner` record; undefined on runs that predate it. */
  recordedOwner: ExecutionOwnerRecord | undefined;
}

type WakeSource =
  | 'immediate'
  | 'signal'
  | 'interval'
  | 'deadline'
  | 'owner_attention'
  | 'owner_disconnect'
  | 'owner_handoff';

type OwnerRequired = Extract<RunResolution, { kind: 'owner_required' }>;

type RunOwnerAttachment =
  | { kind: 'attached'; handle: RunLiveOwnerWatch }
  | { kind: 'unreachable' | 'unproven' }
  | { kind: 'unknown'; recordedOwner: ExecutionOwnerRecord | undefined };

/**
 * Attach to the first endpoint that answers for a run the resolution needs (`runExecutor`).
 * No answer is `unreachable` only when every recorded owner of every executor searched would
 * have its endpoint on this host and user; otherwise this process cannot observe one, and the
 * result is `unknown`, naming the first such owner.
 */
async function attachRunOwner(
  store: RunExecutorReadStore,
  { activeRuns }: OwnerRequired,
  attach: (runId: string) => Promise<RunLiveOwnerWatchResult>
): Promise<RunOwnerAttachment> {
  let missed: Exclude<RunOwnerAttachment, { kind: 'attached' }> = { kind: 'unreachable' };
  for (const run of activeRuns) {
    const executor = await runExecutor(store, run);
    for await (const candidate of executor.endpointRunIds()) {
      const result = await attach(candidate);
      if (result.kind === 'attached') return result;
      if (result.kind === 'unproven') missed = result;
    }
    const unobservable = executor.recordedOwners.filter(owner => !isOwnerEndpointLocal(owner));
    if (missed.kind === 'unreachable' && unobservable.length > 0)
      missed = { kind: 'unknown', recordedOwner: unobservable[0] };
  }
  return missed;
}

/** The executions an attached endpoint answers for; a later claim needs its own. */
function executionsKey({ activeRuns }: OwnerRequired): string {
  return JSON.stringify(activeRuns.map(run => [run.id, executionClaim(run.metadata)]));
}

type OwnerAttachmentKind = RunLiveOwnerWatchResult['kind'] | 'unknown';

/** What a read of the row and its sub-run tree ends the wait with, or what it still waits for. */
type Answer = Extract<RunWaitResult, { kind: 'attention' | 'owner_elsewhere' }>;
type Waiting = Exclude<RunResolution, { kind: 'attention' }>;
const isAnswer = (read: Answer | Waiting): read is Answer =>
  read.kind === 'attention' || read.kind === 'owner_elsewhere';

/** What one read of the row settled: an end of the wait, or the status to keep waiting on. */
type Settled = RunWaitResult | { kind: 'waiting'; observedStatus: WorkflowRunStatus };

/** The owner check after a failed attach: an end of the wait, or the re-read row's state. */
type OwnerRecheck =
  | RunWaitResult
  | {
      kind: 'rechecked';
      observedStatus: WorkflowRunStatus;
      resolution: RunResolution;
      ownerAttachment: OwnerAttachmentKind;
    };

/** Finds the quiet sub-run on another host a run stands for; null when there is none. */
type FindElsewhere = (run: WorkflowRun) => Promise<ElsewhereFacts | null>;

/**
 * Block until durable attention, owner loss, a sub-run gone quiet on another host, deadline, or
 * caller abort. A process goes quiet by time alone; the host's attention observer moves the
 * signal then, or the next poll of a store without one finds it. An open wait keeps its
 * process alive until then. Nothing else has to: the attention signal's timers do not, and a
 * run nobody executes yet has no owner connection.
 */
export async function waitForRunAttention(
  store: RunAttentionWaitStore,
  runId: string,
  opts: RunAttentionWaitOptions = {}
): Promise<RunWaitResult> {
  return waitForRun(store, runId, opts, run => standsForElsewhere(store, run));
}

async function waitForRun(
  store: RunAttentionWaitStore,
  runId: string,
  opts: RunAttentionWaitOptions,
  findElsewhere: FindElsewhere
): Promise<RunWaitResult> {
  const deadlineAt = opts.deadlineMs === undefined ? undefined : Date.now() + opts.deadlineMs;
  if (opts.signal?.aborted) return { kind: 'aborted', runId };
  const wait = openAttentionWait(store, runId, opts, deadlineAt, findElsewhere);
  await wait.subscribe();
  // The period is arbitrary: only the open timer matters.
  const keepAlive = setInterval(() => undefined, 60_000);
  try {
    let wakeSource: WakeSource = 'immediate';
    for (;;) {
      const settled = await wait.settle(wakeSource);
      if (settled.kind !== 'waiting') return settled;
      if (opts.signal?.aborted) return { kind: 'aborted', runId };
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        return { kind: 'deadline', runId, observedStatus: settled.observedStatus };
      }
      wakeSource = await wait.nextWake();
    }
  } finally {
    clearInterval(keepAlive);
    await wait.close();
  }
}

/**
 * One wait's state and its phases: subscribe to the attention signal, settle what the row
 * says (delivering `onAttached` once the required watches hold), wait for the next wake, and
 * close every watch it opened.
 */
function openAttentionWait(
  store: RunAttentionWaitStore,
  runId: string,
  opts: RunAttentionWaitOptions,
  deadlineAt: number | undefined,
  findElsewhere: FindElsewhere
): {
  subscribe: () => Promise<void>;
  settle: (wakeSource: WakeSource) => Promise<Settled>;
  nextWake: () => Promise<WakeSource>;
  close: () => Promise<void>;
} {
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_ATTENTION_POLL_INTERVAL_MS;
  const signal = opts.signal;
  let pendingWake: WakeSource | undefined;
  let wake: ((source: WakeSource) => void) | null = null;
  let ownerWatch: { executions: string; handle: RunLiveOwnerWatch } | undefined;
  let unobservableOwner: ExecutionOwnerRecord | undefined;
  let ownerWatchEnded = false;
  let controlHandoffUntil: number | undefined;
  let attached = false;
  let unsubscribeSignal: (() => Promise<void>) | undefined;

  const queueWake = (source: WakeSource): void => {
    if (wake) wake(source);
    else pendingWake = source;
  };

  const subscribe = async (): Promise<void> => {
    unsubscribeSignal = await store.subscribeAttention?.(() => {
      queueWake('signal');
    });
  };

  const nextWake = (): Promise<WakeSource> => {
    if (pendingWake) {
      const source = pendingWake;
      pendingWake = undefined;
      return Promise.resolve(source);
    }
    return new Promise<WakeSource>(resolve => {
      const timers: ReturnType<typeof setTimeout>[] = [];
      const finish = (source: WakeSource): void => {
        if (wake === null) return;
        wake = null;
        for (const timer of timers) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(source);
      };
      const onAbort = (): void => {
        finish('interval');
      };
      wake = finish;
      const at = (source: WakeSource, wakeAt: number): void => {
        timers.push(setTimeout(() => finish(source), Math.max(0, wakeAt - Date.now())));
      };
      if (unsubscribeSignal === undefined) at('interval', Date.now() + pollIntervalMs);
      // The handoff's grace ends with no write: the re-read then reports a gone owner lost.
      if (controlHandoffUntil !== undefined && controlHandoffUntil > Date.now())
        at('owner_handoff', controlHandoffUntil);
      if (deadlineAt !== undefined) at('deadline', deadlineAt);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };

  const onOwnerEvent = (event: RunLiveOwnerWatchEvent): void => {
    if (event === 'control_handoff') {
      controlHandoffUntil = Date.now() + DETACHED_RUN_STOP_HANDOFF_GRACE_MS;
      queueWake('owner_handoff');
      return;
    }
    ownerWatchEnded = true;
    queueWake(event === 'attention' ? 'owner_attention' : 'owner_disconnect');
  };

  const discardOwnerWatch = (): void => {
    ownerWatch?.handle.unsubscribe();
    ownerWatch = undefined;
    ownerWatchEnded = false;
  };

  const attachOwner = async (resolution: OwnerRequired): Promise<OwnerAttachmentKind> => {
    const executions = executionsKey(resolution);
    if (ownerWatch?.executions === executions && !ownerWatchEnded) return 'attached';
    discardOwnerWatch();
    const attachment = await attachRunOwner(store, resolution, id =>
      watchRunLiveOwner(id, onOwnerEvent)
    );
    if (attachment.kind === 'unknown') unobservableOwner = attachment.recordedOwner;
    if (attachment.kind !== 'attached') return attachment.kind;
    ownerWatch = { executions, handle: attachment.handle };
    return ownerWatchEnded ? 'unproven' : 'attached';
  };

  /** `onAttached` fires once, after the first read whose required watches all hold. */
  const deliverAttached = async (
    observedStatus: WorkflowRunStatus,
    ownerLiveness?: UnknownOwnerLiveness
  ): Promise<void> => {
    if (attached) return;
    attached = true;
    if (ownerLiveness) await opts.onAttached?.(observedStatus, ownerLiveness);
    else await opts.onAttached?.(observedStatus);
  };

  /**
   * No owner answered: a control handoff holds the wait open, a local unreachable owner ends it
   * with the status the run was lost in.
   */
  const ownerLoss = (
    ownerAttachment: OwnerAttachmentKind,
    status: WorkflowRunStatus
  ): LiveRunStatus | undefined => {
    if (controlHandoffUntil !== undefined && Date.now() < controlHandoffUntil) {
      pendingWake = undefined;
      return undefined;
    }
    if (ownerAttachment !== 'unreachable' || !isLiveRunStatus(status)) return undefined;
    controlHandoffUntil = undefined;
    return status;
  };

  /**
   * What the row and its sub-run tree say: the answer that ends the wait, or what to wait for.
   * A stall is an answer only while the process that could end it is not quiet elsewhere.
   */
  const read = async (run: WorkflowRun): Promise<Answer | Waiting> => {
    const resolution = await resolveRunAttention(store, run);
    const stalled =
      resolution.kind === 'attention' && resolution.attention.kind === 'stalled_tool_calls';
    if (stalled || resolution.kind === 'owner_required') {
      const elsewhere = await findElsewhere(run);
      if (elsewhere !== null)
        return { kind: 'owner_elsewhere', runId, observedStatus: run.status, elsewhere };
    }
    return resolution;
  };

  /** Re-read the row before trusting a failed attach: the owner may have just written it. */
  const recheckOwner = async (ownerAttachment: OwnerAttachmentKind): Promise<OwnerRecheck> => {
    const latestRun = await store.getWorkflowRun(runId);
    if (!latestRun) return { kind: 'not_found', runId };
    const resolution = await read(latestRun);
    if (isAnswer(resolution)) return resolution;
    const observedStatus = latestRun.status;
    if (resolution.kind !== 'owner_required') {
      discardOwnerWatch();
      await deliverAttached(observedStatus);
      return { kind: 'rechecked', observedStatus, resolution, ownerAttachment };
    }
    const reattached = await attachOwner(resolution);
    const lostIn = reattached === 'attached' ? undefined : ownerLoss(reattached, observedStatus);
    if (lostIn === undefined)
      return { kind: 'rechecked', observedStatus, resolution, ownerAttachment: reattached };
    const lost = ownerLostRun(await lostRunOf(store, latestRun));
    return { kind: 'owner_lost', runId, observedStatus: lostIn, lost };
  };

  /** The first attach is trusted only after a re-read still asks for that owner. */
  const verifyAttached = async (): Promise<Settled> => {
    const verifiedRun = await store.getWorkflowRun(runId);
    if (!verifiedRun) return { kind: 'not_found', runId };
    const verified = await read(verifiedRun);
    if (isAnswer(verified)) return verified;
    if (verified.kind !== 'owner_required') {
      discardOwnerWatch();
      await deliverAttached(verifiedRun.status);
    } else if ((await attachOwner(verified)) === 'attached' && !ownerWatchEnded) {
      await deliverAttached(verifiedRun.status);
    }
    return { kind: 'waiting', observedStatus: verifiedRun.status };
  };

  const settleOwnerRequired = async (
    required: OwnerRequired,
    status: WorkflowRunStatus
  ): Promise<Settled> => {
    let check: OwnerRecheck = {
      kind: 'rechecked',
      observedStatus: status,
      resolution: required,
      ownerAttachment: await attachOwner(required),
    };
    if (check.ownerAttachment !== 'attached') check = await recheckOwner(check.ownerAttachment);
    if (check.kind !== 'rechecked') return check;
    const { observedStatus, resolution, ownerAttachment } = check;
    if (ownerAttachment === 'unknown' && resolution.kind === 'owner_required') {
      await deliverAttached(observedStatus, {
        kind: 'unknown',
        recordedOwner: unobservableOwner,
      });
    }
    if (ownerAttachment === 'attached' && !attached) return verifyAttached();
    return { kind: 'waiting', observedStatus };
  };

  const settle = async (wakeSource: WakeSource): Promise<Settled> => {
    if (ownerWatchEnded) discardOwnerWatch();
    const run = await store.getWorkflowRun(runId);
    if (!run) return { kind: 'not_found', runId };
    const resolution = await read(run);
    if (isAnswer(resolution)) {
      const attention =
        resolution.kind === 'attention' ? resolution.attention.kind : resolution.kind;
      getLog().debug({ runId, wakeSource, attention }, 'run_attention.resolved');
      return resolution;
    }
    if (resolution.kind === 'owner_required') return settleOwnerRequired(resolution, run.status);
    controlHandoffUntil = undefined;
    discardOwnerWatch();
    await deliverAttached(run.status);
    return { kind: 'waiting', observedStatus: run.status };
  };

  const close = async (): Promise<void> => {
    discardOwnerWatch();
    await unsubscribeSignal?.();
  };

  return { subscribe, settle, nextWake, close };
}

/**
 * The attention watch's owner liveness, by the rule `workflow wait` uses, confirmed by the
 * observation the list and the single read use (`observeRunOwner`), so the three agree. A
 * wait's `owner_lost` is reported only while the run still waits on its own process
 * (`needsOwnProcess`) and its current executors are proven gone: a paused parent whose
 * sub-run was resumed since the wait attached is continued by that sub-run's new process.
 * While one answers or cannot be ruled out, the watch waits again. Null when the run stops
 * needing its own process, including when a sub-run is now the one to name. A running row's
 * tool-call attention is not an end of the wait: a process that died mid-call leaves exactly
 * that row, so the watch reads running rows without it and keeps asking for their owner.
 */
export function runOwnerLossWatch(store: RunAttentionWaitStore): RunOwnerLossWatch {
  return async (runId, signal, claim) => {
    const ownerStore: RunAttentionWaitStore = {
      subscribeAttention: store.subscribeAttention,
      findChildRuns: id => store.findChildRuns(id),
      getWorkflowRun: async id => {
        const run = await store.getWorkflowRun(id);
        // This wait owns only the armed execution. The feed arms any successor;
        // presenting it here would attribute its loss to the prior claim.
        if (id === runId && run && executionClaim(run.metadata) !== claim) return null;
        return withoutRunningAttention(run);
      },
    };
    for (;;) {
      // A quiet owner on another host is not a lost one: the stream reads those by itself.
      const result = await waitForRun(ownerStore, runId, { signal }, async () => null);
      if (result.kind !== 'owner_lost') return null;
      const current = await ownerStore.getWorkflowRun(runId);
      if (current === null || !(await needsOwnProcess(ownerStore, current))) return null;
      const observed = await observeRunOwner(ownerStore, current);
      if (observed === 'unreachable') {
        const stopRequested = runStopRequest(current);
        return {
          observedStatus: result.observedStatus,
          ...(stopRequested === undefined ? {} : { stopRequested }),
        };
      }
      if (observed === null || signal.aborted) return null;
    }
  };
}

/**
 * What this process observes about a row's owner, by the rule `workflow wait` uses for
 * `owner_lost`: a running row, a pending sub-run, or a paused parent whose sub-run tree needs
 * a process. Null when the row's state needs no owner (an ordinary pause, a pending top-level
 * or a terminal row), so it makes no ownership claim.
 * Reads only this process's own ownership, the owner endpoints and the stored row: how long
 * the run has been quiet is not an input, and the run is never mutated.
 */
export async function observeRunOwner(
  store: RunExecutorReadStore,
  run: WorkflowRun
): Promise<RunOwnerObservation | null> {
  const ownerStore = ownerReads(store);
  let current: WorkflowRun | null = run;
  for (let read = 1; ; read++) {
    if (current === null || isTerminalRunStatus(current.status)) return null;
    const resolution = await resolveRunAttention(ownerStore, withoutRunningAttention(current));
    if (resolution.kind !== 'owner_required') return null;
    const attachment = await attachRunOwner(ownerStore, resolution, async id =>
      // This process holds the endpoint, and a probe would only answer itself on the same loop.
      isRunOwnedByThisProcess(id)
        ? { kind: 'attached', handle: { unsubscribe: () => undefined } }
        : watchRunLiveOwner(id, () => undefined)
    );
    if (attachment.kind === 'attached') {
      attachment.handle.unsubscribe();
      return 'reachable';
    }
    if (attachment.kind !== 'unreachable') return 'unknown';
    // An owner closes its endpoint only after its terminal write, so a second read tells a
    // run that just finished from one whose owner is gone.
    if (read === 2) return 'unreachable';
    current = await store.getWorkflowRun(run.id);
  }
}

/**
 * Observe the executor of a `pending` admitted run (`StartExecutorObservation`). Only the
 * run's live-owner endpoint answering proves a process is executing it: `starting`. Without
 * that, the run is read again, because its hand-off record may postdate the caller's copy,
 * and the record (`readStartExecutor`) can prove only absence: a hand-off that started
 * nothing, or a process it named on this host and user that no longer exists. That reads
 * `unowned` once one more read finds the run still pending, since an executor claims the run
 * before it can exit having run it. Every other case reads `unknown`: no record yet, an
 * executor elsewhere, or a live pid, which may be an executor still booting or another
 * process that reused the pid. Null once the run is not pending. Elapsed time is never an
 * input. Observing never changes the run.
 */
export async function observeStartExecutor(
  store: RunAttentionReadStore,
  run: WorkflowRun
): Promise<StartExecutorObservation | null> {
  if (run.status !== 'pending') return null;
  const endpoint = await watchRunLiveOwner(run.id, () => undefined);
  if (endpoint.kind === 'attached') {
    endpoint.handle.unsubscribe();
    return { state: 'starting', executor: handedTo(readStartExecutor(run.metadata)) };
  }
  const current = await store.getWorkflowRun(run.id);
  if (current?.status !== 'pending') return null;
  const record = readStartExecutor(current.metadata);
  const executor = handedTo(record);
  if (endpoint.kind === 'unproven' || !provesAbsence(record)) return { state: 'unknown', executor };
  return (await store.getWorkflowRun(run.id))?.status === 'pending'
    ? { state: 'unowned', executor }
    : null;
}

/** The process the record names, without its kind; null when it names none. */
function handedTo(record: StartExecutorRecord | undefined): StartExecutorObservation['executor'] {
  if (record?.kind !== 'handed_off') return null;
  const { kind: _kind, ...executor } = record;
  return executor;
}

/**
 * True when the record proves nothing runs the start: its hand-off started nothing, or the
 * process it named is on this host and user and no process has its pid (ESRCH).
 */
function provesAbsence(record: StartExecutorRecord | undefined): boolean {
  if (record === undefined) return false;
  if (record.kind === 'hand_off_failed') return true;
  return isOwnerEndpointLocal(record) && isPidProvablyGone(record.pid);
}

/**
 * The run to move on when `run`'s owner is gone: `run` itself, or the sub-run it waits on whose
 * process was lost.
 */
export function lostRunOf(store: RunExecutorReadStore, run: WorkflowRun): Promise<WorkflowRun> {
  return runNeedingProcess(ownerReads(store), run);
}

/**
 * `store` as a question about owners reads it. A process that died mid-call leaves tool-call
 * attention on its running row, so such a row reads without it and asks for its owner instead.
 */
export function ownerReads(store: RunExecutorReadStore): RunExecutorReadStore {
  return {
    findChildRuns: id => store.findChildRuns(id),
    getWorkflowRun: async id => withoutRunningAttention(await store.getWorkflowRun(id)),
  };
}

function withoutRunningAttention(run: WorkflowRun): WorkflowRun;
function withoutRunningAttention(run: WorkflowRun | null): WorkflowRun | null;
function withoutRunningAttention(run: WorkflowRun | null): WorkflowRun | null {
  if (run?.status !== 'running' || !Object.hasOwn(run.metadata, TOOL_CALL_ATTENTION_METADATA_KEY))
    return run;
  const { [TOOL_CALL_ATTENTION_METADATA_KEY]: _attention, ...metadata } = run.metadata;
  return { ...run, metadata };
}
