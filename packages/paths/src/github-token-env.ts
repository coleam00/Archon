/**
 * The env vars gh reads a token from, split by the host they authenticate:
 * github.com and GHE.com tenancies (`*.ghe.com`) use the first pair, a GitHub
 * Enterprise Server host the second. One owner, so the per-user scrub, the forge
 * credential selection and the pack's forge check agree on which names count.
 */
export const GH_DOTCOM_TOKEN_KEYS = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;
export const GH_ENTERPRISE_TOKEN_KEYS = ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'] as const;

export function ghTokenKeysForHost(
  host: string
): typeof GH_DOTCOM_TOKEN_KEYS | typeof GH_ENTERPRISE_TOKEN_KEYS {
  return host === 'github.com' || host.endsWith('.ghe.com')
    ? GH_DOTCOM_TOKEN_KEYS
    : GH_ENTERPRISE_TOKEN_KEYS;
}

/**
 * Set to `1` on an env that carries a run's resolved GitHub identity before the run has a
 * `WORKFLOW_ID`: the Archon CLI the engine spawns with it (the start-time forge check, a
 * `trigger execute` child), and the git the engine runs as the run's user (`remoteReadEnv`).
 * `carriesRunGitHubIdentity` reads it.
 */
export const RUN_GITHUB_IDENTITY_HANDOFF_ENV = 'ARCHON_RUN_GITHUB_IDENTITY';

/**
 * Whether the GitHub token keys in `env` carry a run's identity rather than install
 * configuration: inside a run, or when the engine hands a run's identity on. CLI startup
 * then keeps that identity over Archon's env files, the auth mode selector does not read
 * it as a PAT next to App credentials, and the engine's own git helper does not replace it.
 */
export function carriesRunGitHubIdentity(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.WORKFLOW_ID) || env[RUN_GITHUB_IDENTITY_HANDOFF_ENV] === '1';
}

/**
 * The loopback port of the git credential source that serves this run's GitHub App
 * token (`startGitCredentialSource` in `@archon/core`). Set only by a process that started
 * the source: every App-mode process that executes runs (the server, or a CLI process through
 * its workflow host) starts one, and an App-mode run without one fails before it starts.
 */
export const GIT_CREDENTIAL_PORT_ENV = 'ARCHON_GIT_CREDENTIAL_PORT';
