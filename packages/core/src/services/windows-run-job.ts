import { randomUUID } from 'node:crypto';
import { WindowsJob } from '@archon/paths/windows-job';
import { WINDOWS_RUN_JOB_STOP_MAX_MS } from './run-stop-bounds';

/*
 * The Windows Job Object that holds a detached run owner's whole process tree.
 *
 * The owner places itself in a new named job before it starts anything, so the job's
 * active-process count is the whole tree, orphans included (see `windows-job.ts`).
 *
 * A detached child does leave the runtime's own kill-on-close job: that job allows silent
 * breakaway, and a process breaking away climbs the job chain until a job that forbids it,
 * which is this one.
 *
 * The job is also kill-on-close. The owner holds its only lasting handle (job handles are not
 * inherited), so when the owner process exits for any reason, by finishing, failing, pausing
 * at an approval or being killed, Windows ends every process still in the job. That is how
 * a process a node left running, orphan or not, ends with its run. A stopper's open handle
 * keeps the members alive only until its own terminate.
 *
 * The name is random rather than derived from the PID or run id: a handle a stopper still
 * holds keeps an old job's name alive, and creating a job under an existing name opens that
 * old job. A random name cannot collide, so it is the owner's identity on its own. It lives
 * in `Global\` so a stop from another session (a desktop operator stopping a service-hosted
 * owner) still finds it.
 */

const POLL_INTERVAL_MS = 50;

/**
 * The job this process claimed. Its handle is never closed by hand: the name lives only while
 * a handle is open, and Windows closing it at process exit is what ends leftover members.
 */
let claimed: { readonly name: string; readonly job: WindowsJob } | undefined;

/**
 * Place this process in a new named job and return the job's name. Call it before the
 * process starts anything; later calls return the same name.
 */
export function claimWindowsRunJob(): string {
  if (claimed) return claimed.name;
  const name = `Global\\archon-run-${randomUUID()}`;
  let job: WindowsJob | undefined;
  try {
    job = WindowsJob.create(name);
    // Set before assignment, so this process is never in the job without the limit.
    job.killOnClose();
    job.assignSelf();
  } catch (error) {
    job?.close();
    throw new Error(
      `Could not place detached workflow owner ${String(process.pid)} in a Windows job object (${(error as Error).message})`,
      { cause: error }
    );
  }
  claimed = { name, job };
  return name;
}

/** The name {@link claimWindowsRunJob} returned in this process, if it was called. */
export function currentWindowsRunJob(): string | undefined {
  return claimed?.name;
}

export interface WindowsRunJob {
  /**
   * Terminate every process in the job and return once the job holds none. Throws when
   * that cannot be shown within {@link WINDOWS_RUN_JOB_STOP_MAX_MS}; running out is a
   * failure, never proof that anything died.
   */
  terminate(): Promise<void>;
  close(): void;
}

/**
 * Open the job a detached owner reported. The open handle keeps the job, and so its
 * remaining members, reachable even if the owner exits before {@link WindowsRunJob.terminate}.
 */
export function openWindowsRunJob(name: string, ownerPid: number): WindowsRunJob {
  const unconfirmed = (detail: string): Error =>
    new Error(
      `Could not confirm detached workflow process tree ${String(ownerPid)} exited: ${detail}`
    );
  const job = WindowsJob.openNamed(name);
  if (job === undefined) throw unconfirmed('its job object could not be opened');

  const activeProcesses = (): number => {
    try {
      return job.activeProcesses();
    } catch {
      throw unconfirmed('its job object could not be queried');
    }
  };

  return {
    terminate: async (): Promise<void> => {
      const deadline = Date.now() + WINDOWS_RUN_JOB_STOP_MAX_MS;
      // A member that was mid-spawn adds a member after a terminate, so terminate again
      // while any remain. A failed call is kept only as evidence; the count is the proof.
      let killFailure: string | undefined;
      for (;;) {
        if (!job.terminate()) killFailure = 'TerminateJobObject failed';
        const active = activeProcesses();
        if (active === 0) return;
        if (Date.now() >= deadline) {
          throw unconfirmed(
            `${String(active)} processes in its job are still running` +
              (killFailure ? ` (${killFailure})` : '')
          );
        }
        await new Promise<void>(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
      }
    },
    close: (): void => {
      job.close();
    },
  };
}
