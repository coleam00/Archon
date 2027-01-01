import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { registerSecret } from '@archon/paths/credential-redaction';
import { envPath } from '@archon/paths/env-path';
import {
  GH_DOTCOM_TOKEN_KEYS,
  GH_ENTERPRISE_TOKEN_KEYS,
  GIT_CREDENTIAL_PORT_ENV,
} from '@archon/paths/github-token-env';
import type { RepoRef } from './identity';
import type { ForgeError, ForgeResponse } from './operations';

const execFileAsync = promisify(execFile);

/** The GitHub App as a credential for calls on one host. Its tokens are per repository and short-lived. */
export interface GitHubAppCredential {
  /** What Archon calls this credential, such as `GitHub App archon`. */
  source: string;
  /**
   * Run one call for `repo` on a current App token. `call` can run again on another token, but
   * only after GitHub refused the first as unauthorized. `error` means no token could be had.
   */
  withToken(
    repo: RepoRef,
    call: (token: string) => Promise<ForgeResponse>
  ): Promise<{ response: ForgeResponse } | { error: ForgeError }>;
}

/** The install's GitHub App for a repository host, or undefined when none serves it. */
export type GitHubAppForHost = (host: string) => GitHubAppCredential | undefined;

type ResolvedForgeCredential =
  | { kind: 'selected'; token: string; source: string }
  | ({ kind: 'app' } & GitHubAppCredential)
  | { kind: 'none' }
  | { kind: 'missing' | 'failed'; message: string };

/**
 * The credential of one call: the environment's token, then the machine's `gh` login, then,
 * only where the machine has no login for the host, the GitHub App `appForHost` gives. A login
 * that fails is reported, never replaced, so the identity does not change silently.
 */
export async function selectCredential(
  names: readonly string[],
  github: boolean,
  host: string,
  credentialEnv: NodeJS.ProcessEnv,
  hostEnv: NodeJS.ProcessEnv,
  appRefreshInCredentialEnv = false,
  appForHost?: () => GitHubAppCredential | undefined
): Promise<ResolvedForgeCredential> {
  // The App-owned PATH shim refreshes installation tokens per operation for the
  // run's GitHub host (github.com, or an Enterprise Server). Preserve its dispatch
  // token so the shim recognizes App mode; personal tokens bypass it.
  const refreshApp =
    github &&
    host === appHostName(credentialEnv) &&
    Boolean(credentialEnv.ARCHON_GITHUB_APP_REPO && credentialEnv[GIT_CREDENTIAL_PORT_ENV]) &&
    credentialEnv.GH_TOKEN?.startsWith('ghs_') === true;
  for (const name of names) {
    const token = credentialEnv[name];
    if (token && !refreshApp) return selected(token, name);
  }
  // Empty values are also the engine's per-user credential scrub. Never borrow
  // the host login when a run was explicitly denied a credential.
  if (!refreshApp && names.some(name => credentialEnv[name] !== undefined)) {
    return { kind: 'missing', message: `credential environment ${names.join(' or ')} is empty` };
  }
  if (github) {
    const login = await readGhCredential(host, credentialEnv, hostEnv, {
      refreshApp,
      appRefreshInCredentialEnv,
    });
    const credential = refreshApp ? login : await appWithoutLogin(login, appForHost, host, hostEnv);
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

/** The host name of the run's App-mode GitHub host, as the run's `gh` shim serves it. */
function appHostName(credentialEnv: NodeJS.ProcessEnv): string | undefined {
  const url = credentialEnv.ARCHON_GITHUB_APP_URL;
  // Archon writes it from a parsed GitHub host, so it is always a URL.
  return url ? new URL(url).hostname : undefined;
}

/**
 * `login`, what `gh auth token` gave (`undefined`: `gh` is not installed), or the App when the
 * machine has no login for `host`. The App is looked up only once there is no working login.
 */
async function appWithoutLogin(
  login: ResolvedForgeCredential | undefined,
  appForHost: (() => GitHubAppCredential | undefined) | undefined,
  host: string,
  hostEnv: NodeJS.ProcessEnv
): Promise<ResolvedForgeCredential | undefined> {
  const app = login?.kind === 'selected' ? undefined : appForHost?.();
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
  if ('error' in answer) return { error: named(answer.error) };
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

/** Run `gh` in `env` with no token variable but `tokens`; returns its stdout. */
async function runGh(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  tokens: NodeJS.ProcessEnv = {}
): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, {
    env: {
      ...env,
      // Written as `PATH`: POSIX execFile resolves `gh` only from that key, and on
      // Windows a spread `Path` holds the same value.
      PATH: envPath(env) ?? '',
      ...Object.fromEntries(
        [...GH_ENTERPRISE_TOKEN_KEYS, ...GH_DOTCOM_TOKEN_KEYS].map(key => [key, ''])
      ),
      ...tokens,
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
  credentialEnv: NodeJS.ProcessEnv,
  hostEnv: NodeJS.ProcessEnv,
  {
    refreshApp,
    appRefreshInCredentialEnv,
  }: { refreshApp: boolean; appRefreshInCredentialEnv: boolean }
): Promise<ResolvedForgeCredential | undefined> {
  // An App refresh runs `gh` in the host environment unless the caller says its
  // credential environment is a resolved run environment (see DispatchOptions).
  const ghEnv = refreshApp && appRefreshInCredentialEnv ? credentialEnv : hostEnv;
  try {
    const stdout = await runGh(
      ['auth', 'token', '--hostname', host],
      ghEnv,
      refreshApp
        ? Object.fromEntries(GH_DOTCOM_TOKEN_KEYS.map(key => [key, credentialEnv[key]]))
        : {}
    );
    const token = stdout.trim();
    return token
      ? selected(token, 'gh auth token')
      : { kind: 'failed', message: `gh auth token --hostname ${host} returned an empty token` };
  } catch (error) {
    // gh's stdout, stderr and error message may contain credentials.
    if (refreshApp || !(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
      return {
        kind: 'failed',
        message: `gh auth token --hostname ${host} failed; repair the gh login`,
      };
    }
  }
  return undefined;
}
