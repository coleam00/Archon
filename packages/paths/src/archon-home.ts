/**
 * Where the Archon home is. Loads no logger, directly or through another module: the boot
 * strip (`strip-cwd-env-boot`) resolves the home before anything reads LOG_LEVEL.
 * `home-paths` re-exports these with the paths under the home.
 */
import { homedir } from 'os';
import { join, resolve } from 'path';

/**
 * Expand ~ to home directory
 */
export function expandTilde(path: string): string {
  if (path.startsWith('~')) {
    const pathAfterTilde = path.slice(1).replace(/^[/\\]/, '');
    return join(homedir(), pathAfterTilde);
  }
  return path;
}

/**
 * Whether this is a Docker install. `ARCHON_DOCKER` set to `true` or `false` is the answer; any
 * other value means detect it from WORKSPACE_PATH and HOME. The explicit answer wins because
 * Archon hands its own to the processes it starts (see `archonHomeEnv`), whose WORKSPACE_PATH
 * and HOME may be a project's.
 */
export function isDocker(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ARCHON_DOCKER === 'true') return true;
  if (env.ARCHON_DOCKER === 'false') return false;
  return (
    env.WORKSPACE_PATH === '/workspace' || (env.HOME === '/root' && Boolean(env.WORKSPACE_PATH))
  );
}

/**
 * Get the Archon home directory
 * - Docker: /.archon
 * - Local: ARCHON_HOME, else ARCHON_INSTALL_HOME (see agentArchonHomeEnv), else ~/.archon
 *
 * Always absolute: a relative ARCHON_HOME is resolved against this process's cwd, so the
 * value keeps its meaning when it is handed to a child that runs in another cwd.
 */
export function getArchonHome(env: NodeJS.ProcessEnv = process.env): string {
  if (isDocker(env)) {
    return '/.archon';
  }

  const envHome = env.ARCHON_HOME;
  if (envHome) {
    if (envHome === 'undefined') {
      throw new Error(
        'ARCHON_HOME is set to the literal string "undefined". ' +
          'This indicates a bug where an undefined value was coerced to a string. ' +
          'Unset ARCHON_HOME or provide a valid path.'
      );
    }
    return resolve(expandTilde(envHome));
  }

  // An agent node's env: ARCHON_HOME blank, the install's home carried here.
  if (env.ARCHON_INSTALL_HOME) return resolve(expandTilde(env.ARCHON_INSTALL_HOME));

  return join(homedir(), '.archon');
}
