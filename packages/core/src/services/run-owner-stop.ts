import { awaitProcessGroupsGone } from '@archon/paths/plugin-process';
import type { RunOwnerPreparedStop } from './run-owner-preparation';
import {
  requestRunLiveOwnerStop,
  RunLiveOwnerStopUnavailableError,
  type RunLiveOwnerStopLease,
  type RunLiveOwnerStopRefusal,
} from './run-live-owner';
import { TERMINATION_CONFIRM_MS, TERMINATION_GRACE_MS } from './run-stop-bounds';
import { openWindowsRunJob, type WindowsRunJob } from './windows-run-job';

/*
 * The one path that stops a detached run owner: prove the exact-run owner through its
 * live-owner endpoint, take its termination lease, terminate its process tree, wait.
 * Every cancel and abandon surface goes through it (`cancelWorkflow`, `abandonWorkflow`).
 */

const POLL_INTERVAL_MS = 50;

export interface DetachedRunStopReport {
  /** What the owner's process left that could not be confirmed gone, one line each. */
  warnings: string[];
}

export interface DetachedRunStopTarget {
  /** The detached owner's PID, as the owner itself reported it. */
  readonly pid: number;
  stop(): Promise<DetachedRunStopReport>;
  release(): void;
}

/**
 * No termination lease. Callers render the operator message from `reason` and `detail`
 * (see `cancelWorkflow` and `abandonWorkflow`), so this message only names the facts.
 */
export class DetachedRunOwnerUnavailableError extends Error {
  constructor(
    runId: string,
    readonly detail: string,
    /** `undefined` when the request failed before the endpoint could be asked. */
    readonly reason: RunLiveOwnerStopRefusal | undefined
  ) {
    super(`No live detached owner gave a termination lease for run ${runId} (${detail}).`);
    this.name = 'DetachedRunOwnerUnavailableError';
  }
}

/** Ask the live exact-run owner for an opaque termination lease. */
export async function requestDetachedRunStop(runId: string): Promise<DetachedRunStopTarget> {
  let lease: RunLiveOwnerStopLease;
  try {
    lease = await requestRunLiveOwnerStop(runId);
  } catch (error) {
    if (error instanceof RunLiveOwnerStopUnavailableError) {
      throw new DetachedRunOwnerUnavailableError(runId, error.detail, error.reason);
    }
    throw new DetachedRunOwnerUnavailableError(
      runId,
      error instanceof Error ? error.message : String(error),
      undefined
    );
  }

  return {
    pid: lease.pid,
    stop: async (): Promise<DetachedRunStopReport> => {
      let windowsJob: WindowsRunJob | undefined;
      try {
        // Opened before committing, so a refused stop announces no handoff. The open
        // handle keeps the job reachable even if the owner exits before the kill.
        if (process.platform === 'win32') windowsJob = openOwnerWindowsJob(lease);
        const prepared = await lease.commit();
        if (prepared && process.platform !== 'win32')
          return await stopPreparedOwner(lease, prepared);
        return await terminateDetachedProcessTree(lease.pid, () => lease.isLive(), windowsJob);
      } finally {
        windowsJob?.close();
        lease.release();
      }
    },
    release: (): void => {
      lease.release();
    },
  };
}

function openOwnerWindowsJob(lease: RunLiveOwnerStopLease): WindowsRunJob {
  // An owner from an Archon version without job objects: nothing can confirm its tree gone.
  if (lease.windowsJob === undefined) {
    throw new Error(
      `Could not confirm detached workflow process tree ${String(lease.pid)} exited: its owner reported no job object`
    );
  }
  return openWindowsRunJob(lease.windowsJob, lease.pid);
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitUntilGone(exists: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (exists()) {
    if (Date.now() >= deadline) return false;
    await new Promise<void>(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return true;
}

function assertTerminableOwner(pid: number, ownsLiveLease: () => boolean): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    throw new Error(`Refusing to terminate invalid detached owner PID ${String(pid)}`);
  }
  if (!ownsLiveLease()) {
    throw new Error(`Detached workflow owner ${String(pid)} released its termination lease`);
  }
}

/** Signal the owner's process group. False when the group is already gone. */
function signalOwnerGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    if (processExists(pid)) {
      throw new Error(
        `Detached workflow owner ${String(pid)} is alive but does not own process group ${String(pid)}`
      );
    }
    return false;
  }
}

/** Terminate the process tree while its exact-run owner holds the IPC lease open. */
async function terminateDetachedProcessTree(
  pid: number,
  ownsLiveLease: () => boolean,
  windowsJob: WindowsRunJob | undefined
): Promise<DetachedRunStopReport> {
  assertTerminableOwner(pid, ownsLiveLease);
  if (windowsJob) {
    try {
      await windowsJob.terminate();
      return { warnings: [] };
    } catch (error) {
      await assertOwnerGone(pid);
      return { warnings: [error instanceof Error ? error.message : String(error)] };
    }
  }

  const gone = { warnings: [] };
  if (!signalOwnerGroup(pid, 'SIGTERM')) return gone;
  if (await waitUntilGone(() => processGroupExists(pid), TERMINATION_GRACE_MS)) return gone;
  if (!signalOwnerGroup(pid, 'SIGKILL')) return gone;
  await assertOwnerGone(pid);
  return { warnings: await unconfirmedGroups([pid]) };
}

/** A killed owner still there executes its run: the stop is refused, not recorded. */
async function assertOwnerGone(pid: number): Promise<void> {
  if (!(await waitUntilGone(() => processExists(pid), TERMINATION_CONFIRM_MS)))
    throw new Error(`Detached workflow owner ${String(pid)} is still running`);
}

/**
 * Each of `pgids` not confirmed gone, one line each. The owner is gone and cannot be stopped
 * again, so a group that stays is reported for the run to be held, never thrown.
 */
async function unconfirmedGroups(pgids: readonly number[]): Promise<string[]> {
  try {
    const running = await awaitProcessGroupsGone(pgids, TERMINATION_CONFIRM_MS);
    return running.map(pgid => `process group ${String(pgid)} (still running after SIGKILL)`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return pgids.map(pgid => `process group ${String(pgid)} (${reason})`);
  }
}

async function stopPreparedOwner(
  lease: RunLiveOwnerStopLease,
  prepared: RunOwnerPreparedStop
): Promise<DetachedRunStopReport> {
  if (lease.pid === process.pid || !lease.isLive())
    throw new Error('Detached owner has no live termination lease');
  process.kill(-lease.pid, 'SIGKILL');
  await assertOwnerGone(lease.pid);
  const live = prepared.groups.filter(group => !group.leaderReaped).map(group => group.pgid);
  return { warnings: [...(await unconfirmedGroups([lease.pid, ...live])), ...prepared.warnings] };
}
