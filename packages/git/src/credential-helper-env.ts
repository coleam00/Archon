/**
 * The command-scoped git config, through GIT_CONFIG_PARAMETERS, that decides which
 * credential helpers git asks for the GitHub host. Nothing here writes a config file.
 */
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { getArchonHome } from '@archon/paths';
import { resolveGitHubHost } from './github-host';

const execFileAsync = promisify(execFile);

/** One `key=value` entry as git writes it into GIT_CONFIG_PARAMETERS: single-quoted. */
export function gitConfigParameter(key: string, value: string): string {
  return `'${`${key}=${value}`.replaceAll("'", "'\\''")}'`;
}

/**
 * Append entries to the GIT_CONFIG_PARAMETERS in `env`, keeping what is already there.
 * Later entries win, and an empty helper resets the list built before it, so an entry
 * appended here also overrides an inherited one.
 */
export function appendGitConfigParameters(
  env: NodeJS.ProcessEnv,
  entries: readonly string[]
): string {
  const inherited = env.GIT_CONFIG_PARAMETERS?.trim();
  return [...(inherited ? [inherited] : []), ...entries].join(' ');
}

/**
 * A helper that serves GH_TOKEN as read when git runs; the token never enters the
 * config. It answers only `get`, so git's `store` and `erase` never write the user's
 * token into another helper's store, and with an empty GH_TOKEN it answers nothing,
 * so git fails rather than falling back.
 */
export const GH_TOKEN_HELPER =
  '!f() { test "$1" = get && test -n "$GH_TOKEN" || exit 0; echo username=x-access-token; echo "password=$GH_TOKEN"; }; f';

/** The git config value that runs the helper script at `helperPath`, quoted for git's shell. */
export function credentialHelperCommand(helperPath: string): string {
  return `!'${helperPath.replaceAll("'", "'\"'\"'")}'`;
}

/**
 * The env that makes git ask Archon's credential helper, and no other, for the GitHub host
 * (see `archonHelperEnv` in run-credential-env.ts for which runs get it, and
 * {@link engineGitEnv} for Archon's own git). Every helper for
 * that host is reset first: a host login (keychain, `gh auth git-credential`) cannot answer
 * for the run, and git's `store` after a push, which goes to every helper in the list, cannot
 * keep the run's token there. Helpers for other hosts are untouched. The helper asks by
 * repository path, so git gets the token for the repository it is talking to.
 */
export function archonCredentialHelperEnv(
  helperPath: string,
  fallback: 'installation-token' | 'none',
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const github = resolveGitHubHost(env).webUrl;
  const helperKey = `credential.${github}.helper`;
  return {
    GIT_CONFIG_PARAMETERS: appendGitConfigParameters(env, [
      gitConfigParameter(helperKey, ''),
      gitConfigParameter(helperKey, credentialHelperCommand(helperPath)),
      // When Archon's helper cannot answer (a CLI run with no server port), a run that holds
      // its installation token in GH_TOKEN falls back to it, never to a host login. A run
      // without one (a folder project) must not reach an inherited GH_TOKEN. Neither helper
      // stores anything.
      ...(fallback === 'installation-token'
        ? [gitConfigParameter(helperKey, GH_TOKEN_HELPER)]
        : []),
      gitConfigParameter(`credential.${github}.useHttpPath`, 'true'),
    ]),
  };
}

/** Where Archon installs its git credential helper script (see `installCredentialHelperScript`). */
export function archonCredentialHelperPath(): string {
  return resolve(getArchonHome(), 'bin', 'git-credential-archon');
}

/** Subcommands that talk to a remote, so may ask a credential helper and store its answer. */
const REMOTE_SUBCOMMANDS = new Set(['fetch', 'pull', 'push', 'ls-remote', 'remote']);

/** The subcommand of a git argument list and the `-C` directory before it, if any. */
function gitInvocation(args: readonly string[]): { subcommand?: string; dir?: string } {
  let dir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-C') dir = args[++i];
    else if (arg === '-c') i++;
    else if (!arg.startsWith('-')) return { subcommand: arg, dir };
  }
  return { dir };
}

/**
 * The env for a git command Archon itself runs. In an App-mode server (the env carries an
 * Archon git credential and the server's port), a remote command in a checkout where Archon
 * registered its helper for the GitHub host asks that helper and no other: no inherited
 * helper (the macOS keychain, `gh auth git-credential`) answers for it, or stores the
 * installation token after it. Every other command, and every checkout without Archon's
 * helper, keeps its env unchanged and authenticates as before, with the operator's own
 * credentials. Per call, so the processes Archon starts inherit nothing from it.
 */
export async function engineGitEnv(
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv }
): Promise<NodeJS.ProcessEnv> {
  const env = options.env ?? process.env;
  if (!env.ARCHON_GIT_CREDENTIAL || !env.ARCHON_PORT) return env;
  const { subcommand, dir } = gitInvocation(args);
  if (!subcommand || !REMOTE_SUBCOMMANDS.has(subcommand)) return env;
  const helperKey = `credential.${resolveGitHubHost(env).webUrl}.helper`;
  const command = credentialHelperCommand(archonCredentialHelperPath());
  // The checkout's helper list, or the call's own (a run's env names Archon's helper too).
  const configured = await execFileAsync('git', ['config', '--get-all', helperKey], {
    cwd: dir === undefined ? options.cwd : resolve(options.cwd ?? '.', dir),
    env,
    windowsHide: true,
  }).then(
    ({ stdout }) => stdout.split(/\r?\n/).includes(command),
    // Exit 1 when the key is unset; any other failure leaves the command as it was.
    () => false
  );
  if (!configured) return env;
  return { ...env, ...archonCredentialHelperEnv(archonCredentialHelperPath(), 'none', env) };
}
