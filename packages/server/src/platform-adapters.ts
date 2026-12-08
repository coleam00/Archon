import { GitHubAdapter } from '@archon/adapters';
import {
  type ConversationLockManager,
  initializeWorkflowGitHubAppAuth,
  isPerUserGitHubEnabled,
  getDecryptedAccessToken,
  type GitHubAuth,
  type IGitHubAppAuthProvider,
} from '@archon/core';
import type { IWorkflowPlatform } from '@archon/workflows/deps';
import {
  GITHUB_PAT_KEYS,
  selectGitHubAuthMode,
  type GitHubAuthModeDecision,
} from '@archon/core/utils/github-auth-mode';
import { getLog } from './server-log';

/**
 * The platforms the server delivers to. Both collections are live: `/api/health` and the
 * workflow resume target read them after chat plugins, which start after the HTTP listener.
 */
export interface PlatformRegistry {
  readonly workflowPlatforms: Map<string, IWorkflowPlatform>;
  readonly activePlatforms: string[];
}

export function activatePlatform(
  registry: PlatformRegistry,
  adapter: IWorkflowPlatform,
  label: string
): void {
  registry.workflowPlatforms.set(adapter.getPlatformType(), adapter);
  registry.activePlatforms.push(label);
}

export interface PlatformAdapterContext {
  readonly lockManager: ConversationLockManager;
  readonly botName: string;
  readonly registry: PlatformRegistry;
  /** Chat plugin ids; an installed plugin supersedes the bundled adapter with the same id. */
  readonly installedChatIds: ReadonlySet<string>;
}

export interface PlatformAdapters {
  github: GitHubAdapter | null;
  githubAppAuthProvider: IGitHubAppAuthProvider | null;
}

export const NO_PLATFORM_ADAPTERS: PlatformAdapters = {
  github: null,
  githubAppAuthProvider: null,
};

function botMention(mentionEnvVar: string, botName: string): string {
  return process.env[mentionEnvVar] || process.env.BOT_DISPLAY_NAME || botName;
}

/** Starts the GitHub adapter when the environment configures it. */
export async function startPlatformAdapters(
  ctx: PlatformAdapterContext
): Promise<PlatformAdapters> {
  // GitHub adapter: dual-mode (App vs PAT). Fail fast if both are configured —
  // silently preferring one would create 3am debugging sessions for an operator
  // who copy-pasted half a config and didn't realise the other half was already
  // set in /etc/archon/.env. (PRD: "fail-fast on misconfig".)
  const ghAuthMode = selectGitHubAuthMode(process.env);
  if (ghAuthMode.kind === 'conflict') {
    throw new Error(ghAuthMode.message);
  }
  return startGitHubAdapter(ghAuthMode, ctx);
}

async function startGitHubAdapter(
  mode: Exclude<GitHubAuthModeDecision, { kind: 'conflict' }>,
  ctx: PlatformAdapterContext
): Promise<Pick<PlatformAdapters, 'github' | 'githubAppAuthProvider'>> {
  switch (mode.kind) {
    case 'app':
      return startGitHubAppAdapter(ctx);
    case 'pat':
      return { github: await startGitHubPatAdapter(mode, ctx), githubAppAuthProvider: null };
    case 'none':
      getLog().info('github_adapter_skipped');
      return { github: null, githubAppAuthProvider: null };
  }
}

async function startGitHubAppAdapter(
  ctx: PlatformAdapterContext
): Promise<{ github: GitHubAdapter; githubAppAuthProvider: IGitHubAppAuthProvider }> {
  const webhookSecret = process.env.WEBHOOK_SECRET;
  const githubAppAuthProvider = initializeWorkflowGitHubAppAuth();
  if (!githubAppAuthProvider || !webhookSecret) {
    throw new Error('GitHub App mode misconfigured: App credentials and WEBHOOK_SECRET required');
  }
  if (!isPerUserGitHubEnabled()) {
    getLog().warn(
      'github_app.per_user_disabled — set TOKEN_ENCRYPTION_KEY (and GITHUB_APP_CLIENT_ID) to enable per-user GitHub identity'
    );
  }
  const auth: GitHubAuth = { kind: 'app', provider: githubAppAuthProvider };
  // Per-user comment attribution: when enabled, let the adapter author PR/
  // issue comments under the originating user's GitHub identity. Resolver
  // returns undefined for unconnected users → bot identity fallback.
  const getUserToken = isPerUserGitHubEnabled()
    ? async (userId: string): Promise<string | undefined> =>
        (await getDecryptedAccessToken(userId)) ?? undefined
    : undefined;
  const github = new GitHubAdapter(
    auth,
    webhookSecret,
    ctx.lockManager,
    botMention('GITHUB_BOT_MENTION', ctx.botName),
    { getUserToken }
  );
  await github.start();
  activatePlatform(ctx.registry, github, 'GitHub (App)');
  getLog().info({ slug: githubAppAuthProvider.slug }, 'github.adapter_mode_app');
  return { github, githubAppAuthProvider };
}

async function startGitHubPatAdapter(
  mode: Extract<GitHubAuthModeDecision, { kind: 'pat' }>,
  ctx: PlatformAdapterContext
): Promise<GitHubAdapter> {
  const patToken = process.env[mode.tokenKey];
  const webhookSecret = process.env.WEBHOOK_SECRET;
  if (!patToken || !webhookSecret) {
    throw new Error(
      `GitHub PAT mode misconfigured: ${GITHUB_PAT_KEYS.join(' or ')} and WEBHOOK_SECRET required`
    );
  }
  const auth: GitHubAuth = { kind: 'pat', token: patToken };
  const github = new GitHubAdapter(
    auth,
    webhookSecret,
    ctx.lockManager,
    botMention('GITHUB_BOT_MENTION', ctx.botName)
  );
  await github.start();
  activatePlatform(ctx.registry, github, 'GitHub');
  getLog().info({ tokenKey: mode.tokenKey }, 'github.adapter_mode_pat');
  return github;
}
