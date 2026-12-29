import {
  carriesRunGitHubIdentity,
  GH_DOTCOM_TOKEN_KEYS as GITHUB_PAT_KEYS,
  GITHUB_APP_CREDENTIAL_KEYS,
  GITHUB_APP_PRIVATE_KEY_KEYS,
  readGitHubAppEnv,
} from '@archon/paths/github-token-env';

export { GITHUB_APP_CREDENTIAL_KEYS, GITHUB_APP_PRIVATE_KEY_KEYS, GITHUB_PAT_KEYS };

export type GitHubPatKey = (typeof GITHUB_PAT_KEYS)[number];

export type GitHubAuthModeDecision =
  | { kind: 'app' }
  | { kind: 'pat'; tokenKey: GitHubPatKey }
  | { kind: 'none' }
  | { kind: 'conflict'; message: string; fixes: readonly string[] };

/** The first PAT key in precedence order with a nonempty value: the token Archon uses. */
export function findGitHubPatKey(env: NodeJS.ProcessEnv): GitHubPatKey | undefined {
  return GITHUB_PAT_KEYS.find(key => Boolean(env[key]));
}

/** Runtime activation uses raw env truthiness; setup checks nonblank values before skipping collection. */
export function selectGitHubAuthMode(env: NodeJS.ProcessEnv): GitHubAuthModeDecision {
  const app = readGitHubAppEnv(env);
  const hasGitHubApp = Boolean(
    app.GITHUB_APP_ID &&
      GITHUB_APP_PRIVATE_KEY_KEYS.some(key => Boolean(app[key])) &&
      env.WEBHOOK_SECRET
  );
  // A run's token (inside a node, or handed to a CLI the engine spawns) is the run's
  // identity, not install configuration, so it neither selects PAT mode nor conflicts.
  const patKey = carriesRunGitHubIdentity(env) ? undefined : findGitHubPatKey(env);

  const hasAppCredential = GITHUB_APP_CREDENTIAL_KEYS.some(key => Boolean(app[key]));
  if (hasAppCredential && patKey) {
    const fixes = [
      `for App mode unset ${GITHUB_PAT_KEYS.join(' and ')}`,
      'for PAT mode unset GITHUB_APP_ID and its private key',
    ];
    return {
      kind: 'conflict',
      message:
        `GitHub adapter misconfigured: both App mode (GITHUB_APP_ID) and PAT mode (${patKey}) ` +
        `are configured. Pick one: ${fixes.join(', or ')}.`,
      fixes,
    };
  }
  if (hasGitHubApp) return { kind: 'app' };
  if (patKey && env.WEBHOOK_SECRET) return { kind: 'pat', tokenKey: patKey };
  return { kind: 'none' };
}
