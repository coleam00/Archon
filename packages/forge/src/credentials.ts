import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { registerSecret } from '@archon/paths/credential-redaction';
import { envPath } from '@archon/paths/env-path';
import { GH_DOTCOM_TOKEN_KEYS, GH_ENTERPRISE_TOKEN_KEYS } from '@archon/paths/github-token-env';
import type { RepoRef } from './identity';
import type { ForgeError, ForgeResponse } from './operations';
import { appProjectOf, appToken } from './run-app-token';

const execFileAsync = promisify(execFile);

/** The GitHub App as a credential for calls on one host. Its tokens are per repository and short-lived. */
export interface GitHubAppCredential {
  /** What Archon calls this credential, such as `GitHub App archon`. */
  source: string;
  /**
   * Run one call for `repo` on a current App token. `call` can run again on another token, but
   * only after GitHub refused the first as unauthorized. `error` means no token could be had;
   * `appNotInstalled` says the reason is that the App is not installed for `repo`.
   */
  withToken(
    repo: RepoRef,
    call: (token: string) => Promise<ForgeResponse>
  ): Promise<{ response: ForgeResponse } | { error: ForgeError; appNotInstalled?: boolean }>;
}

/** The install's GitHub App for a repository host, or undefined when none serves it. */
export type GitHubAppForHost = (host: string) => GitHubAppCredential | undefined;

type ResolvedForgeCredential =
  | { kind: 'selected'; token: string; source: string }
  | ({ kind: 'app' } & GitHubAppCredential)
  | { kind: 'none' }
  | { kind: 'missing' | 'failed'; message: string };

/** Why a dispatch got no credential, as the error it answers with. */
export function credentialFailure(
  credential: Extract<ResolvedForgeCredential, { kind: 'missing' | 'failed' }>
): ForgeError {
  return {
    kind: credential.kind === 'failed' ? 'process_failed' : 'no_credential',
    message: credential.message,
  };
}

/** The next step when the forge refuses the check's read with the credential `from` names. */
export function rejectedCredentialRemedy(from?: string): string {
  const source = from ? ` from ${from}` : '';
  return `The forge rejected the credential${source} for the check's pull-request read: give it read access to the repository's pull requests, replace or refresh it, or connect your GitHub identity again when per-user GitHub is on.`;
}

/** What one call's credential is selected from. */
interface CredentialSelection {
  /** The variables the plugin reads its token from, in order. */
  names: readonly string[];
  /** Whether the plugin is GitHub's own, with GitHub's variables. */
  github: boolean;
  host: string;
  /** The `owner/repo` the call is about; undefined for a check that names none yet. */
  repository: string | undefined;
  credentialEnv: NodeJS.ProcessEnv;
  hostEnv: NodeJS.ProcessEnv;
  /** Where the App project, its source's port and the credential for it are read from. */
  appEnv: NodeJS.ProcessEnv;
  appForHost: () => GitHubAppCredential | undefined;
}

/**
 * The credential of one call: where the env names an App project, a current App token; else the
 * environment's token, then the machine's `gh` login, then, only where the machine has no login
 * for the host, the GitHub App `appForHost` gives. A credential that fails is reported, never
 * replaced, so the identity does not change silently.
 */
export async function selectCredential({
  names,
  github,
  host,
  repository,
  credentialEnv,
  hostEnv,
  appEnv,
  appForHost,
}: CredentialSelection): Promise<ResolvedForgeCredential> {
  // The environment's installation token is the one the work started with, and it expires. A
  // personal token or an emptied variable is not the App's and is read as it is.
  const app =
    github && credentialEnv.GH_TOKEN?.startsWith('ghs_') ? appProjectOf(appEnv) : undefined;
  if (app?.url.hostname === host) {
    const answer = await appToken(app, appEnv, repository ?? app.project);
    return 'token' in answer
      ? { kind: 'selected', token: answer.token, source: "the project's GitHub App" }
      : { kind: 'failed', message: answer.message };
  }
  for (const name of names) {
    const token = credentialEnv[name];
    if (token) return selected(token, name);
  }
  // Empty values are also the engine's per-user credential scrub. Never borrow
  // the host login when a run was explicitly denied a credential.
  if (names.some(name => credentialEnv[name] !== undefined)) {
    return { kind: 'missing', message: `credential environment ${names.join(' or ')} is empty` };
  }
  if (github) {
    const login = await readGhCredential(host, hostEnv);
    const credential = await appWithoutLogin(login, appForHost, host, hostEnv);
    if (credential) return credential;
  }
  if (names.length === 0) return { kind: 'none' };
  return {
    kind: 'missing',
    message: `credential environment ${names.join(' or ')} is not set${github ? '; gh is not installed' : ''}`,
  };
}

/** A selected token is masked in every log and captured output from here on. */
function selected(token: string, source: string): ResolvedForgeCredential {
  registerSecret(token);
  return { kind: 'selected', token, source };
}

/**
 * `login`, what `gh auth token` gave (`undefined`: `gh` is not installed), or the App when the
 * machine has no login for `host`. The App is looked up only once there is no working login.
 */
async function appWithoutLogin(
  login: ResolvedForgeCredential | undefined,
  appForHost: () => GitHubAppCredential | undefined,
  host: string,
  hostEnv: NodeJS.ProcessEnv
): Promise<ResolvedForgeCredential | undefined> {
  const app = login?.kind === 'selected' ? undefined : appForHost();
  if (!app) return login;
  switch (login === undefined ? 'none' : await ghLoginState(host, hostEnv)) {
    case 'none':
      return { kind: 'app', ...app };
    case 'present':
      return login;
    case 'unknown':
      return {
        kind: 'failed',
        message: `gh auth token --hostname ${host} failed, and gh could not say whether it has a login for ${host}. Archon uses ${app.source} only when there is none: repair gh's configuration, or update gh to 2.81 or later`,
      };
  }
}

/**
 * One call for `repo` as the App. A failure names the App: GitHub answers 404 for a repository
 * taken out of the installation, and the operator must see whose access is missing.
 */
export async function callAsApp(
  app: GitHubAppCredential,
  repo: RepoRef,
  call: (token: string) => Promise<ForgeResponse>
): ReturnType<GitHubAppCredential['withToken']> {
  const named = (error: ForgeError): ForgeError => ({
    ...error,
    message: `${app.source}: ${error.message}`,
  });
  const answer = await app.withToken(repo, call);
  if ('error' in answer) return { ...answer, error: named(answer.error) };
  const { response } = answer;
  return { response: response.ok ? response : { ...response, error: named(response.error) } };
}

const ghStatusSchema = z.object({ hosts: z.record(z.string(), z.unknown()) });

/** Whether `gh` has a login for `host`, working or not. `--json` needs gh 2.81. */
async function ghLoginState(
  host: string,
  hostEnv: NodeJS.ProcessEnv
): Promise<'none' | 'present' | 'unknown'> {
  try {
    const stdout = await runGh(['auth', 'status', '--hostname', host, '--json', 'hosts'], hostEnv);
    const { hosts } = ghStatusSchema.parse(JSON.parse(stdout));
    return Object.keys(hosts).length === 0 ? 'none' : 'present';
  } catch {
    // The caller reports it. gh's output and error may contain credentials.
    return 'unknown';
  }
}

/** Run `gh` in `env` with no token variable, so it answers for its login; returns its stdout. */
async function runGh(args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, {
    env: {
      ...env,
      // Written as `PATH`: POSIX execFile resolves `gh` only from that key, and on
      // Windows a spread `Path` holds the same value.
      PATH: envPath(env) ?? '',
      ...Object.fromEntries(
        [...GH_ENTERPRISE_TOKEN_KEYS, ...GH_DOTCOM_TOKEN_KEYS].map(key => [key, ''])
      ),
    },
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
    encoding: 'utf8',
    windowsHide: true,
  });
  return stdout;
}

async function readGhCredential(
  host: string,
  hostEnv: NodeJS.ProcessEnv
): Promise<ResolvedForgeCredential | undefined> {
  try {
    const token = (await runGh(['auth', 'token', '--hostname', host], hostEnv)).trim();
    return token
      ? selected(token, 'gh auth token')
      : { kind: 'failed', message: `gh auth token --hostname ${host} returned an empty token` };
  } catch (error) {
    // gh's stdout, stderr and error message may contain credentials.
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
      return {
        kind: 'failed',
        message: `gh auth token --hostname ${host} failed; repair the gh login`,
      };
    }
  }
  return undefined;
}
