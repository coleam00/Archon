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
 * Every env var gh reads a token from: github.com, GitHub Enterprise Server, and
 * Copilot. A per-user run sets each one itself, so none of the host's reaches it.
 */
export const GITHUB_TOKEN_KEYS: readonly string[] = [
  ...GH_DOTCOM_TOKEN_KEYS,
  ...GH_ENTERPRISE_TOKEN_KEYS,
  'COPILOT_GITHUB_TOKEN',
];

/** What redirects gh's and git's stored logins: the scrub's, and a connected user's git helper. */
export const STORED_LOGIN_KEYS = ['GH_CONFIG_DIR', 'GIT_CONFIG_PARAMETERS'] as const;

/**
 * Every key that carries the GitHub identity of a run or a chat turn: the tokens and the
 * stored-login redirects. Where an env carries one, Archon's env files must not replace any of
 * them (see `loadCliEnv`). Only the token keys are secrets.
 */
export const RUN_GITHUB_IDENTITY_KEYS: readonly string[] = [
  ...GITHUB_TOKEN_KEYS,
  ...STORED_LOGIN_KEYS,
];

/**
 * Set on an env that carries a resolved GitHub identity where no `WORKFLOW_ID` says so.
 * `carriesRunGitHubIdentity` reads it, and its value says whether a detached child gets that
 * identity too (`withDetachedGitHubIdentity`):
 *
 * - `1`: no, it is lent for one piece of work. A chat turn's (`withTurnGithubAccess`), the
 *   Archon CLI the engine spawns before the run exists (the start-time forge check, a
 *   `start execute` child), and the git the engine runs as the run's user (`remoteReadIdentity`).
 * - {@link RUN_GITHUB_IDENTITY_PASSED_ON}: yes. A detached process started from a run's node,
 *   which carries that run's identity but not its `WORKFLOW_ID`.
 */
export const RUN_GITHUB_IDENTITY_HANDOFF_ENV = 'ARCHON_RUN_GITHUB_IDENTITY';
export const RUN_GITHUB_IDENTITY_PASSED_ON = 'run';

/**
 * Whether the GitHub token keys in `env` carry the identity of a run or a chat turn rather than
 * install configuration: inside a run, or where the marker says so. CLI startup
 * then keeps that identity over Archon's env files, the auth mode selector does not read
 * it as a PAT next to App credentials, and the engine's own git helper does not replace it.
 */
export function carriesRunGitHubIdentity(env: NodeJS.ProcessEnv): boolean {
  const marker = env[RUN_GITHUB_IDENTITY_HANDOFF_ENV];
  return Boolean(env.WORKFLOW_ID) || marker === '1' || marker === RUN_GITHUB_IDENTITY_PASSED_ON;
}

/**
 * The loopback port of the git credential source that serves the GitHub App token of this run
 * or chat turn (`startGitCredentialSource` in `@archon/core`). Set only by a process that started
 * the source: every App-mode process that executes runs (the server, or a CLI process through
 * its workflow host) starts one, and an App-mode run without one fails before it starts.
 */
export const GIT_CREDENTIAL_PORT_ENV = 'ARCHON_GIT_CREDENTIAL_PORT';

/**
 * The environment key the git credential helper, the `gh` shim and `archon forge` read: the
 * `<holder>.<secret>` credential they present to the source on {@link GIT_CREDENTIAL_PORT_ENV},
 * formatted by `formatGitCredential` in `@archon/workflows/run-git-credential-binding`.
 */
export const GIT_CREDENTIAL_ENV_KEY = 'ARCHON_GIT_CREDENTIAL';

/**
 * The App project of a run or a chat turn: its `owner/repo`, and the web root of its GitHub host.
 * `archon forge` and the `gh` shim ask the source with them.
 */
export const GITHUB_APP_REPO_ENV = 'ARCHON_GITHUB_APP_REPO';
export const GITHUB_APP_URL_ENV = 'ARCHON_GITHUB_APP_URL';

/** The commit author of the person a run or a chat turn acts as. */
export const GIT_AUTHOR_NAME_ENV = 'GIT_AUTHOR_NAME';
export const GIT_AUTHOR_EMAIL_ENV = 'GIT_AUTHOR_EMAIL';

/**
 * `env` with the GitHub identity a detached child gets of it. The child outlives the work of the
 * process that starts it, and may start other people's runs.
 *
 * - An identity lent with the marker `1` is removed, in a run's node too. Keys are removed rather
 *   than emptied, so Archon's env files supply the install's own values.
 * - Any other run's identity is passed on, and marked {@link RUN_GITHUB_IDENTITY_PASSED_ON},
 *   since the child does not carry the run's `WORKFLOW_ID`.
 * - Otherwise the keys are install configuration, and `env` is returned as it is.
 */
export function withDetachedGitHubIdentity(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env[RUN_GITHUB_IDENTITY_HANDOFF_ENV] !== '1')
    return carriesRunGitHubIdentity(env)
      ? { ...env, [RUN_GITHUB_IDENTITY_HANDOFF_ENV]: RUN_GITHUB_IDENTITY_PASSED_ON }
      : env;
  const lent = new Set([
    ...RUN_GITHUB_IDENTITY_KEYS,
    RUN_GITHUB_IDENTITY_HANDOFF_ENV,
    GIT_CREDENTIAL_ENV_KEY,
    GIT_CREDENTIAL_PORT_ENV,
    GITHUB_APP_REPO_ENV,
    GITHUB_APP_URL_ENV,
    GIT_AUTHOR_NAME_ENV,
    GIT_AUTHOR_EMAIL_ENV,
  ]);
  return Object.fromEntries(Object.entries(env).filter(([key]) => !lent.has(key)));
}

/**
 * The env keys that name the install's GitHub App identity. One install serves one
 * operator, so the CLI, the server and every run it executes read them only from the
 * install env (the process environment or `ARCHON_HOME/.env`); a repository's
 * `.archon/.env` that sets one is refused by the env loader.
 */
export const GITHUB_APP_PRIVATE_KEY_KEYS = [
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_PRIVATE_KEY_PATH',
] as const;
export const GITHUB_APP_CREDENTIAL_KEYS = [
  'GITHUB_APP_ID',
  ...GITHUB_APP_PRIVATE_KEY_KEYS,
] as const;
export const GITHUB_APP_KEYS = [
  ...GITHUB_APP_CREDENTIAL_KEYS,
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_INSTALLATION_ID',
] as const;

export type GitHubAppKey = (typeof GITHUB_APP_KEYS)[number];

/**
 * The GitHub App settings in `env`. Runtime authentication reads App settings only through
 * this, so reading a key that {@link GITHUB_APP_KEYS} does not name is a type error, and
 * every setting it reads is one the env loader keeps to the install env.
 */
export function readGitHubAppEnv(env: NodeJS.ProcessEnv): Partial<Record<GitHubAppKey, string>> {
  const app: Partial<Record<GitHubAppKey, string>> = {};
  for (const key of GITHUB_APP_KEYS) {
    const value = env[key];
    if (value !== undefined) app[key] = value;
  }
  return app;
}

/** Where the install's GitHub App private key comes from. */
export type GitHubAppPrivateKeySource =
  { kind: 'inline'; value: string } | { kind: 'path'; path: string };

/**
 * The App private key's source in `env`: a nonblank inline `GITHUB_APP_PRIVATE_KEY` wins over a
 * nonblank `GITHUB_APP_PRIVATE_KEY_PATH`. The runtime and the home backup both read the key
 * through this, so they agree on which one the install uses.
 */
export function githubAppPrivateKeySource(
  env: NodeJS.ProcessEnv
): GitHubAppPrivateKeySource | undefined {
  const app = readGitHubAppEnv(env);
  if (app.GITHUB_APP_PRIVATE_KEY?.trim())
    return { kind: 'inline', value: app.GITHUB_APP_PRIVATE_KEY };
  if (app.GITHUB_APP_PRIVATE_KEY_PATH?.trim())
    return { kind: 'path', path: app.GITHUB_APP_PRIVATE_KEY_PATH };
  return undefined;
}
