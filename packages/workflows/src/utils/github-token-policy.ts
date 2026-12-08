/**
 * Per-user GitHub token policy for workflow subprocesses.
 *
 * Prevents a workflow run from silently inheriting the shared org (or another
 * user's) GitHub credentials through `process.env`. When per-user GitHub is
 * enabled AND the run was initiated by a specific user, the run's subprocess
 * env is rewritten so:
 *
 *   - User has a personal token → inject it as GH_TOKEN / GITHUB_TOKEN (and the
 *     Enterprise keys gh reads when the GitHub host is an Enterprise Server), and
 *     point git's credential helper for the GitHub host at it (see
 *     {@link connectedGithubEnv}), so neither the host's stored logins nor the
 *     repository's bot helper answer git over HTTPS to it. COPILOT_GITHUB_TOKEN is
 *     always cleared (Copilot is a paid SaaS; an OAuth token does not grant
 *     equivalent access), and so are the Enterprise keys on github.com.
 *   - User has NO personal token:
 *       - ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK=true → keep the org token
 *         (legacy behavior — opt-in).
 *       - Otherwise (default) → scrub, so `gh` and `git` cannot authenticate as
 *         the org, the operator, or another user (see {@link scrubbedGithubEnv}).
 *
 * A run with no originating userId is NOT scrubbed: trusted server context. A CLI
 * run carries the CLI user, so it is treated like any user-owned run. Per-user
 * mode disabled (solo PAT installs) is NEVER scrubbed — there is no "other user"
 * to leak to.
 *
 * Adapted from the #1774 donor: the KEYCLOAK_URL mode-detector is replaced by an
 * injected `perUserEnabled` flag (resolved from `isPerUserGitHubEnabled()` at
 * the call site) so this module stays pure and dependency-free.
 */
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveGitHubHost } from '@archon/git';
import {
  GH_DOTCOM_TOKEN_KEYS,
  GH_ENTERPRISE_TOKEN_KEYS,
  ghTokenKeysForHost,
} from '@archon/paths/github-token-env';

/**
 * Every env var gh reads a token from: github.com, GitHub Enterprise Server, and
 * Copilot. A per-user run sets each one itself, so none of the host's reaches it.
 */
const SENSITIVE_KEYS = [
  ...GH_DOTCOM_TOKEN_KEYS,
  ...GH_ENTERPRISE_TOKEN_KEYS,
  'COPILOT_GITHUB_TOKEN',
] as const;

/** Where the scrub sends gh and git instead of the host's stored logins. */
const STORED_LOGIN_KEYS = ['GH_CONFIG_DIR', 'GIT_CONFIG_PARAMETERS'] as const;

const clearedTokens = (): Record<string, string> =>
  Object.fromEntries(SENSITIVE_KEYS.map(key => [key, '']));

/** One `key=value` entry as git writes it into GIT_CONFIG_PARAMETERS: single-quoted. */
function gitConfigParameter(key: string, value: string): string {
  return `'${`${key}=${value}`.replaceAll("'", "'\\''")}'`;
}

/**
 * Append entries to the GIT_CONFIG_PARAMETERS in `env`, keeping what is already there.
 * Later entries win, and an empty helper resets the list built before it, so an entry
 * appended here also overrides an inherited one.
 */
function appendGitConfigParameters(env: NodeJS.ProcessEnv, entries: readonly string[]): string {
  const inherited = env.GIT_CONFIG_PARAMETERS?.trim();
  return [...(inherited ? [inherited] : []), ...entries].join(' ');
}

/**
 * A helper that serves GH_TOKEN as read when git runs; the token never enters the
 * config. It answers only `get`, so git's `store` and `erase` never write the user's
 * token into another helper's store, and with an empty GH_TOKEN it answers nothing,
 * so git fails rather than falling back.
 */
const GH_TOKEN_HELPER =
  '!f() { test "$1" = get && test -n "$GH_TOKEN" || exit 0; echo username=x-access-token; echo "password=$GH_TOKEN"; }; f';

/** The git config value that runs the helper script at `helperPath`, quoted for git's shell. */
export function credentialHelperCommand(helperPath: string): string {
  return `!'${helperPath.replaceAll("'", "'\"'\"'")}'`;
}

/**
 * The env that makes git ask Archon's credential helper, and no other, for the GitHub host
 * (see `archonHelperEnv` in run-credential-env.ts for which runs get it). Every helper for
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

export function isOrgTokenFallbackAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK;
  return v === 'true' || v === '1';
}

/**
 * The scrub for a per-user run with no personal token.
 *
 * Emptying the token keys is not enough on its own: `gh` treats an empty GH_TOKEN
 * as unset and falls back to the host's stored login (hosts.yml or the keyring),
 * and git reaches that login, or another stored one, through its credential
 * helpers. So the scrub also:
 *
 *   - points GH_CONFIG_DIR at a path that does not exist. gh then finds no host
 *     login and does not create the directory on read. The path is unique per
 *     resolution, so a run that logs in there cannot hand that login to another
 *     user's run.
 *   - appends `credential.helper=` to GIT_CONFIG_PARAMETERS, the variable git
 *     itself uses to pass `-c` settings to child processes. An empty helper resets
 *     the helper list built from git's config files (osxkeychain, store,
 *     `gh auth git-credential`). Settings already in it are kept. GIT_CONFIG_COUNT
 *     would also work for git, but Codex drops env vars whose names contain `KEY`
 *     from its shells, which would leave a count with no `GIT_CONFIG_KEY_0` and
 *     break every git command there. A connected user's env uses the same channel
 *     ({@link connectedGithubEnv}).
 *
 * An existing GIT_CONFIG_PARAMETERS in the host environment (`env`) is kept. A
 * codebase env entry for it is replaced: it is git's internal channel, not
 * project configuration.
 */
function scrubbedGithubEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  // Typed by STORED_LOGIN_KEYS, so the redirects and the list `loadCliEnv` protects
  // cannot drift apart: a missing or extra key fails to compile.
  const redirects: Record<(typeof STORED_LOGIN_KEYS)[number], string> = {
    GH_CONFIG_DIR: join(tmpdir(), `archon-gh-scrubbed-${randomUUID()}`),
    GIT_CONFIG_PARAMETERS: appendGitConfigParameters(env, [
      gitConfigParameter('credential.helper', ''),
    ]),
  };
  return { ...clearedTokens(), ...redirects };
}

/**
 * The env for a per-user run whose user has a personal token.
 *
 * gh reads GH_TOKEN (the Enterprise keys on an Enterprise Server). git does not: without
 * a helper of its own it would ask the host's helpers (a keychain login) or the
 * repository's bot helper first. So this resets every helper for the GitHub host
 * (`GITHUB_URL`, or github.com) and adds {@link GH_TOKEN_HELPER}, scoped to that host's
 * web root so helpers for other hosts are untouched. Appended after an inherited GIT_CONFIG_PARAMETERS,
 * it also restores git over HTTPS for a run started from a scrubbed caller, whose
 * `credential.helper=` reset it inherits. GH_CONFIG_DIR is left as inherited: gh uses
 * GH_TOKEN before any stored login.
 */
function connectedGithubEnv(env: NodeJS.ProcessEnv, userToken: string): Record<string, string> {
  const github = resolveGitHubHost(env).webUrl;
  const helperKey = `credential.${github}.helper`;
  const enterprise = ghTokenKeysForHost(new URL(github).hostname) === GH_ENTERPRISE_TOKEN_KEYS;
  return {
    ...clearedTokens(),
    GH_TOKEN: userToken,
    GITHUB_TOKEN: userToken,
    ...(enterprise
      ? Object.fromEntries(GH_ENTERPRISE_TOKEN_KEYS.map(key => [key, userToken]))
      : {}),
    GIT_CONFIG_PARAMETERS: appendGitConfigParameters(env, [
      gitConfigParameter(helperKey, ''),
      gitConfigParameter(helperKey, GH_TOKEN_HELPER),
    ]),
  };
}

/**
 * Resolve the GitHub token overrides to apply on top of process.env for a run.
 *
 * Conventions:
 *   - non-empty value → set this env var
 *   - empty string '' → scrub: `gh`/`git` treat an empty value the same as unset
 *   - key absent      → no opinion; inherit from process.env as-is
 *
 * Empty-string scrub composes with both env-construction styles: subprocess env
 * builders (which spread `...process.env, ...overrides`, so '' wins over the org
 * token) and AI-provider `requestOptions.env` (same merge semantics).
 */
export function resolveGithubTokenOverrides(
  perUserEnabled: boolean,
  userId: string | null | undefined,
  userToken: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  if (!perUserEnabled) return {};
  if (!userId) return {}; // server-initiated trusted run

  if (userToken) return connectedGithubEnv(env, userToken);

  if (isOrgTokenFallbackAllowed(env)) return {};

  return scrubbedGithubEnv(env);
}

/** Exported for tests + audit logging — never inject these as user data. */
export const GITHUB_TOKEN_KEYS: readonly string[] = SENSITIVE_KEYS;

/**
 * Every key that carries a run's GitHub identity: the tokens and the keys that
 * redirect gh's and git's stored logins (the scrub's, and a connected user's git
 * helper). Inside a run, Archon's env files must not replace any of
 * them (see `loadCliEnv`). Only the token keys are secrets.
 */
export const RUN_GITHUB_IDENTITY_KEYS: readonly string[] = [
  ...SENSITIVE_KEYS,
  ...STORED_LOGIN_KEYS,
];
