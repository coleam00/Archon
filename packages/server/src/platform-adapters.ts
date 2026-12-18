import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import { GitHubAdapter } from '@archon/adapters';
import {
  type ConversationLockManager,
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
  /** What the operator operations read on this server, for the adapters' chat turns. */
  readonly operatorDeps: OperatorDeps;
}

export interface PlatformAdapters {
  github: GitHubAdapter | null;
}

export const NO_PLATFORM_ADAPTERS: PlatformAdapters = { github: null };

function botMention(mentionEnvVar: string, botName: string): string {
  return process.env[mentionEnvVar] || process.env.BOT_DISPLAY_NAME || botName;
}

/**
 * Starts the GitHub webhook adapter when the environment configures it: in App mode when
 * the server has App credentials and WEBHOOK_SECRET, in PAT mode as `selectGitHubAuthMode`
 * decides. WEBHOOK_SECRET gates only this adapter, never the App credentials.
 */
export async function startPlatformAdapters(
  ctx: PlatformAdapterContext,
  githubAppAuthProvider: IGitHubAppAuthProvider | null
): Promise<PlatformAdapters> {
  if (githubAppAuthProvider) {
    const webhookSecret = process.env.WEBHOOK_SECRET;
    if (webhookSecret) {
      return { github: await startGitHubAppAdapter(ctx, githubAppAuthProvider, webhookSecret) };
    }
    getLog().info({ reason: 'webhook_secret_unset' }, 'github_adapter_skipped');
    return { github: null };
  }
  // No App credential key is set (the provider would exist or boot would have failed),
  // so the decision here is PAT or nothing.
  const mode = selectGitHubAuthMode(process.env);
  if (mode.kind === 'pat') {
    return { github: await startGitHubPatAdapter(mode, ctx) };
  }
  getLog().info('github_adapter_skipped');
  return { github: null };
}

async function startGitHubAppAdapter(
  ctx: PlatformAdapterContext,
  githubAppAuthProvider: IGitHubAppAuthProvider,
  webhookSecret: string
): Promise<GitHubAdapter> {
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
    ctx.operatorDeps,
    botMention('GITHUB_BOT_MENTION', ctx.botName),
    { getUserToken }
  );
  await github.start();
  activatePlatform(ctx.registry, github, 'GitHub (App)');
  getLog().info({ slug: githubAppAuthProvider.slug }, 'github.adapter_mode_app');
  return github;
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
    ctx.operatorDeps,
    botMention('GITHUB_BOT_MENTION', ctx.botName)
  );
  await github.start();
  activatePlatform(ctx.registry, github, 'GitHub');
  getLog().info({ tokenKey: mode.tokenKey }, 'github.adapter_mode_pat');
  return github;
}
