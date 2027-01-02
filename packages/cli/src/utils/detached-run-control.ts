import { getArchonHome } from '@archon/paths/archon-paths';
import { archonCliInvocation } from '@archon/paths/cli-command';
import { withDetachedGitHubIdentity } from '@archon/paths/github-token-env';
import { RUN_JOB_ESCAPE_ENV, startRunJobEscapeBroker } from '@archon/paths/run-job-broker';

export const DETACHED_RUN_OWNER_ENV = 'ARCHON_DETACHED_RUN_OWNER';

/**
 * The env of an Archon child spawned detached: this process's env with the engine's home,
 * which is absolute, so a child launched from an agent's shell (ARCHON_HOME blank, the home
 * in ARCHON_INSTALL_HOME) or into another cwd opens the same home and store.
 *
 * The child executes, drains or follows other work, so it is no process of the run whose node
 * may have started it and carries neither that run's id nor its node's identity: a run's
 * leftover processes are found by the id they were started with (`leftover-processes.ts` in
 * core), so clearing it in the child would be too late. What started a run is recorded by the
 * calling command, before the child. `withDetachedGitHubIdentity` decides which GitHub identity
 * the child gets, and a caller adds the new run's own.
 *
 * `ownsRun` marks the child as a run's owner. What the child must not have is `''` rather than
 * deleted, so `.env` loading cannot restore it.
 */
export function detachedChildEnv(ownsRun: boolean): NodeJS.ProcessEnv {
  return {
    ...withDetachedGitHubIdentity(process.env),
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    ARCHON_HOME: getArchonHome(),
    [DETACHED_RUN_OWNER_ENV]: ownsRun ? '1' : '',
  };
}

/**
 * Whether this process is a run's detached owner. Reads the marker once and clears it, before
 * any node subprocess can inherit it, and claims what `archon workflow cancel` terminates.
 */
export async function takeDetachedRunOwnership(): Promise<boolean> {
  if (process.env[DETACHED_RUN_OWNER_ENV] !== '1') return false;
  Reflect.deleteProperty(process.env, DETACHED_RUN_OWNER_ENV);
  await claimDetachedRunProcessOwner();
  return true;
}

/**
 * Take the process container that active cancellation will stop, before the marked owner
 * starts anything. On POSIX that is the process group the owner must already lead; on
 * Windows it is a job object the owner joins here (see `windows-run-job.ts`), after
 * starting the broker that lets the detached owners the run itself starts (a resume, an
 * executor for a start it records) leave that job (see `run-job-escape.ts`). Throws when the owner cannot hold it, so a run nobody could cancel
 * never starts.
 */
export async function claimDetachedRunProcessOwner(): Promise<void> {
  if (process.platform === 'win32') {
    // Loaded here, not at the top: CLI startup reads `DETACHED_RUN_OWNER_ENV` from this
    // module and must not load core (`check:cli-import-boundary`).
    const job = await import('@archon/core/services/windows-run-job');
    if (job.currentWindowsRunJob() !== undefined) return;
    process.env[RUN_JOB_ESCAPE_ENV] = await startRunJobEscapeBroker(archonCliInvocation());
    job.claimWindowsRunJob();
    return;
  }
  if (!processGroupExists(process.pid)) {
    throw new Error(
      `Refusing detached run control because process ${String(process.pid)} does not own process group ${String(process.pid)}`
    );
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
