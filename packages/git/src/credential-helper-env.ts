/**
 * The command-scoped git config, through GIT_CONFIG_PARAMETERS, that decides which
 * credential helpers git asks for the GitHub host. Nothing here writes a config file.
 */
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { getArchonHome } from '@archon/paths';
import {
  GIT_CREDENTIAL_ENV_KEY,
  GIT_CREDENTIAL_PORT_ENV,
  carriesRunGitHubIdentity,
} from '@archon/paths/github-token-env';
import { shellQuote } from '@archon/paths/shell-word';
import { type GitDeadline, timeLeft } from './git-deadline';
import { type GitRunOptions, gitCallDirectory, toGitFailure } from './git-failure';
import { resolveGitHubHost } from './github-host';

const execFileAsync = promisify(execFile);

/** One `key=value` entry as git writes it into GIT_CONFIG_PARAMETERS: single-quoted. */
export function gitConfigParameter(key: string, value: string): string {
  return shellQuote(`${key}=${value}`);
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
 * token into another helper's store. With an empty GH_TOKEN it stops git (`quit=1`), so git
 * fails rather than asking an askpass program or the terminal, which would answer as the
 * operator.
 */
export const GH_TOKEN_HELPER =
  '!f() { test "$1" = get || exit 0; test -n "$GH_TOKEN" || { echo "archon: no GitHub token for this process" >&2; echo quit=1; exit 0; }; echo username=x-access-token; echo "password=$GH_TOKEN"; }; f';

/**
 * The git config value that runs the helper script at `helperPath`, quoted for git's shell.
 * `'stop'` passes `--stop-on-failure` (git appends the action after it), so the helper quits
 * git with its reason when it cannot answer; only {@link archonCredentialHelperEnv}, the chain
 * the engine writes for App-mode git, asks for that. `'fall-through'` is the registration in a
 * checkout's own config: there a failing helper lets git ask the next one, whatever the
 * process env holds, as any helper does.
 */
export function credentialHelperCommand(
  helperPath: string,
  onFailure: 'fall-through' | 'stop'
): string {
  const command = `!'${helperPath.replaceAll("'", "'\"'\"'")}'`;
  return onFailure === 'stop' ? `${command} --stop-on-failure` : command;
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
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const github = resolveGitHubHost(env).webUrl;
  const helperKey = `credential.${github}.helper`;
  // Archon's helper, registered to stop on failure, quits git with its reason when the
  // credential source does not answer, so it is the only helper in the list and nothing else
  // answers or stores in its place.
  return {
    GIT_CONFIG_PARAMETERS: appendGitConfigParameters(env, [
      gitConfigParameter(helperKey, ''),
      gitConfigParameter(helperKey, credentialHelperCommand(helperPath, 'stop')),
      gitConfigParameter(`credential.${github}.useHttpPath`, 'true'),
    ]),
  };
}

/** Where Archon installs its git credential helper script (see `installCredentialHelperScript`). */
export function archonCredentialHelperPath(): string {
  return join(getArchonHome(), 'bin', 'git-credential-archon');
}

/**
 * Checkouts whose git config registers Archon's helper for the GitHub host, by directory.
 * Only "yes" is kept: Archon never removes its helper, so it stays true, while any process
 * (the CLI, the server, a detached child) may register it where this one last read "no".
 */
const checkoutsWithArchonHelper = new Set<string>();

async function checkoutHasArchonHelper(
  dir: string,
  env: NodeJS.ProcessEnv,
  deadline: GitDeadline
): Promise<boolean> {
  const helperKey = `credential.${resolveGitHubHost(env).webUrl}.helper`;
  // Exactly what `installCredentialHelper` registers in a checkout.
  const command = credentialHelperCommand(archonCredentialHelperPath(), 'fall-through');
  const key = `${dir}\0${helperKey}\0${command}`;
  if (checkoutsWithArchonHelper.has(key)) return true;
  // The checkout's config files only: a call's own GIT_CONFIG_PARAMETERS that names the
  // helper (a run's env) already resets the list itself. `-C` names the checkout in a failure.
  const args = ['-C', dir, 'config', '--get-all', helperKey];
  const probe: GitRunOptions = { env: { ...env, GIT_CONFIG_PARAMETERS: '' }, windowsHide: true };
  const options: GitRunOptions = { ...probe, timeout: await timeLeft(deadline, args, probe) };
  const configured = await execFileAsync('git', args, options).then(
    ({ stdout }) => stdout.split(/\r?\n/).includes(command),
    async (cause: unknown) => {
      const failure = await toGitFailure(cause, args, options, deadline);
      // "No" runs the engine's git with the operator's own helpers, so only git's definite
      // answers give it: exit 1 (the key is unset) or no repository there. Anything else,
      // a timeout included, fails the call that asked.
      if (failure.code === 1 || failure.kind === 'not_repository') return false;
      throw failure;
    }
  );
  if (configured) checkoutsWithArchonHelper.add(key);
  return configured;
}

/**
 * The env for a git command Archon itself runs. In a process that started the credential
 * source (the env carries an Archon git credential and the source's port), a command in a checkout where Archon
 * registered its helper for the GitHub host asks that helper and no other: no inherited
 * helper (the macOS keychain, `gh auth git-credential`) answers for it, or stores the
 * installation token after it. Every command in a checkout without Archon's helper keeps
 * its env unchanged and authenticates as before, with the operator's own credentials. So
 * does a command whose env carries a run's GitHub identity (`carriesRunGitHubIdentity`): it
 * already chose its helpers (a run-as user's token or scrub, or the run's own App helper),
 * and the engine's App credential must not answer in their place. Per call, so the
 * processes Archon starts inherit nothing from it.
 *
 * Reading the checkout's config runs under the call's `deadline`, which the command then
 * shares: the probe and the command together end within the call's one bound. A probe that
 * fails other than with git's "not set" or "no repository" throws a masked `GitFailure`
 * naming the command and the checkout, never a quiet switch to the operator's helpers.
 */
export async function engineGitEnv(
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; deadline: GitDeadline }
): Promise<NodeJS.ProcessEnv> {
  const env = options.env ?? process.env;
  if (
    !env[GIT_CREDENTIAL_ENV_KEY] ||
    !env[GIT_CREDENTIAL_PORT_ENV] ||
    carriesRunGitHubIdentity(env)
  )
    return env;
  const checkout = resolve(gitCallDirectory(args, options.cwd) ?? '.');
  if (!(await checkoutHasArchonHelper(checkout, env, options.deadline))) return env;
  return { ...env, ...archonCredentialHelperEnv(archonCredentialHelperPath(), env) };
}
