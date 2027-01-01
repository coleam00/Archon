import { spawn } from 'node:child_process';
import { exitedUnclassified, GitFailure } from './errors';
import { execFileAsync } from './exec';
import { GIT_TREE_TIMEOUT_MS } from './git-timeouts';

/**
 * Let git tidy up the clone that `checkout` belongs to, if it is due: the automatic maintenance
 * that `turnOffAutomaticMaintenance` (`@archon/paths/git-config-env`) keeps every other git from
 * starting. Skipped for a directory in no repository, and where the operator's own config turns
 * automatic maintenance off.
 *
 * Git's `objects/maintenance.lock` keeps two of these off one clone, and one that meets the
 * lock does nothing. A maintenance killed with SIGKILL leaves the lock for good, and one ended
 * with SIGTERM drops it while its repack goes on. So nothing stops this one: it leads its own
 * process group, which the stop of a run does not reach, and after `GIT_TREE_TIMEOUT_MS` it is
 * left to finish alone. On Windows a run's job still ends it when the run's process exits.
 */
export async function tidyClone(checkout: string): Promise<void> {
  // Without the command-scoped entries, which hold Archon's own `maintenance.auto=false`.
  const env = { ...process.env, GIT_CONFIG_PARAMETERS: '' };
  if (!(await maintenanceWanted(checkout, env))) return;
  const child = spawn('git', ['-C', checkout, 'maintenance', 'run', '--auto'], {
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.unref();
      resolve();
    }, GIT_TREE_TIMEOUT_MS);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else
        reject(new Error(`git maintenance run --auto in ${checkout} ended with ${code ?? signal}`));
    });
  });
}

async function maintenanceWanted(checkout: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const args = ['-C', checkout, 'config', '--type=bool', '--get', 'maintenance.auto'];
  try {
    return (await execFileAsync('git', args, { env })).stdout.trim() !== 'false';
  } catch (error) {
    if (error instanceof GitFailure && error.kind === 'not_repository') return false;
    if (exitedUnclassified(error, [1])) return true; // the key is unset
    throw error;
  }
}
