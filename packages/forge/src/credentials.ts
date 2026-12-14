import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { registerSecret } from '@archon/paths/credential-redaction';
import { envPath } from '@archon/paths/env-path';
import {
  GH_DOTCOM_TOKEN_KEYS,
  GH_ENTERPRISE_TOKEN_KEYS,
  GIT_CREDENTIAL_PORT_ENV,
} from '@archon/paths/github-token-env';

const execFileAsync = promisify(execFile);

type ResolvedForgeCredential =
  | { kind: 'selected'; token: string; source: string }
  | { kind: 'none' }
  | { kind: 'missing' | 'failed'; message: string };

export async function selectCredential(
  names: readonly string[],
  github: boolean,
  host: string,
  credentialEnv: NodeJS.ProcessEnv,
  hostEnv: NodeJS.ProcessEnv,
  appRefreshInCredentialEnv = false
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
    const credential = await readGhCredential(host, credentialEnv, hostEnv, {
      refreshApp,
      appRefreshInCredentialEnv,
    });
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
    const { stdout } = await execFileAsync('gh', ['auth', 'token', '--hostname', host], {
      env: {
        ...ghEnv,
        // Written as `PATH`: POSIX execFile resolves `gh` only from that key, and on
        // Windows a spread `Path` holds the same value.
        PATH: envPath(ghEnv) ?? '',
        ...Object.fromEntries(GH_ENTERPRISE_TOKEN_KEYS.map(key => [key, ''])),
        ...Object.fromEntries(
          GH_DOTCOM_TOKEN_KEYS.map(key => [key, refreshApp ? credentialEnv[key] : ''])
        ),
      },
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
    });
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
