import { getArchonHome } from '@archon/paths/archon-paths';
import { publishArchonCliCommand } from '@archon/paths/cli-command';
import { loadArchonEnv } from '@archon/paths/env-loader';
import { carriesRunGitHubIdentity } from '@archon/paths/github-token-env';
import { stripCwdEnv } from '@archon/paths/strip-cwd-env';

/**
 * Load ~/.archon/.env and <cwd>/.archon/.env into the supplied environment, and
 * return the environment forge plugin processes run with.
 *
 * Inside a run, or when the engine hands a run's identity to a CLI it spawns before the
 * run exists, a token or stored-login redirect the engine set carries the run's
 * identity; neither Archon env file may replace or restore it. An absent key is no
 * opinion, so the env files still supply it (see github-token-policy). Imported only
 * for a workflow identity: CLI startup must not load workflow modules otherwise
 * (check:cli-import-boundary).
 */
export async function loadCliEnv(
  cwd: string,
  options: { env?: NodeJS.ProcessEnv } = {}
): Promise<NodeJS.ProcessEnv> {
  const env = options.env ?? process.env;
  const runGithubCredentials = carriesRunGitHubIdentity(env)
    ? (
        await import('@archon/workflows/utils/github-token-policy')
      ).RUN_GITHUB_IDENTITY_KEYS.flatMap(key => {
        const value = env[key];
        return value === undefined ? [] : [[key, value] as const];
      })
    : [];
  let forgeTrustedEnv: NodeJS.ProcessEnv = {};
  loadArchonEnv(cwd, {
    env,
    afterUserLoad: () => {
      // Forge plugin processes run with the environment as the user scope left it, so
      // the repository's `.archon/.env` can supply a credential (passed separately) but
      // cannot change the environment an executable plugin runs in.
      for (const [key, value] of runGithubCredentials) env[key] = value;
      forgeTrustedEnv = { ...env };
    },
  });
  // gh's stored login is runtime identity, like HOME, and must not be redirected
  // by repo env and then inherited as a run identity by a nested CLI invocation.
  if (forgeTrustedEnv.GH_CONFIG_DIR === undefined) delete env.GH_CONFIG_DIR;
  else env.GH_CONFIG_DIR = forgeTrustedEnv.GH_CONFIG_DIR;
  for (const [key, value] of runGithubCredentials) env[key] = value;
  return forgeTrustedEnv;
}

/**
 * Move the process to `cwd` and rebuild process.env from the inherited env, as if the CLI had
 * started there; keys the boot stripped stay stripped, and the Archon home stays the same.
 */
export async function enterDirectory(cwd: string, inheritedEnv: NodeJS.ProcessEnv): Promise<void> {
  // A relative ARCHON_HOME names a directory under the shell's, not under `cwd`.
  const archonHome = getArchonHome(inheritedEnv);
  process.chdir(cwd);
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, inheritedEnv);
  if (inheritedEnv.ARCHON_HOME) process.env.ARCHON_HOME = archonHome;
  stripCwdEnv();
  await loadCliEnv(process.cwd());
  publishArchonCliCommand();
}
