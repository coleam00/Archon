/**
 * Bundled adapters that now ship only as chat plugins. An install still
 * configured for one (its env var set) without a plugin of that id gets a boot
 * notice naming the install command. Delete this once no install can still
 * carry the retired configuration.
 */
export const SLACK_PLUGIN = {
  id: 'slack',
  envVar: 'SLACK_BOT_TOKEN',
  installSource: 'coleam00/Archon/plugins/chat-slack',
  guidance:
    'Docker images provision Slack offline when SLACK_BOT_TOKEN is set. Check provisioning logs and restart with a current image. Outside Docker, install the plugin and restart.',
} as const;

const RETIRED_ADAPTERS = [SLACK_PLUGIN];

export interface RetiredAdapterNotice {
  id: string;
  command: string;
  guidance: string;
}

export function retiredAdapterNotices(
  env: NodeJS.ProcessEnv,
  installedChatIds: ReadonlySet<string>
): RetiredAdapterNotice[] {
  return RETIRED_ADAPTERS.filter(
    adapter => env[adapter.envVar] && !installedChatIds.has(adapter.id)
  ).map(adapter => ({
    id: adapter.id,
    command: `archon plugin add ${adapter.installSource}`,
    guidance: adapter.guidance,
  }));
}

/**
 * Adapters deleted from Archon with no maintained replacement: Archon supports
 * only Slack for chat and only GitHub for forges. Stored conversations of these
 * platforms still read, and a community plugin can take over the id.
 * `configured` lists the variables that together started the bundled adapter;
 * `silence` is the one to unset. GITLAB_TOKEN, GITEA_TOKEN and their URLs still
 * authenticate clones, so a token alone gets no notice.
 */
const REMOVED_ADAPTERS = [
  { id: 'telegram', name: 'Telegram', kind: 'chat', configured: ['TELEGRAM_BOT_TOKEN'] },
  { id: 'discord', name: 'Discord', kind: 'chat', configured: ['DISCORD_BOT_TOKEN'] },
  {
    id: 'gitea',
    name: 'Gitea',
    kind: 'forge',
    configured: ['GITEA_URL', 'GITEA_TOKEN', 'GITEA_WEBHOOK_SECRET'],
    silence: 'GITEA_WEBHOOK_SECRET',
  },
  {
    id: 'gitlab',
    name: 'GitLab',
    kind: 'forge',
    configured: ['GITLAB_TOKEN', 'GITLAB_WEBHOOK_SECRET'],
    silence: 'GITLAB_WEBHOOK_SECRET',
  },
] as const;

type RemovedAdapter = (typeof REMOVED_ADAPTERS)[number];

const PLUGIN_EXAMPLE = {
  chat: 'https://github.com/coleam00/Archon/tree/main/plugins/chat-slack',
  forge: 'https://github.com/coleam00/Archon/tree/main/plugins/forge-github',
} as const;

function removedMessage(adapter: RemovedAdapter): string {
  return `The bundled ${adapter.name} adapter was removed from Archon, which now supports only Slack for chat and GitHub for forges. ${adapter.name} can come back as a community ${adapter.kind} plugin: see https://archon.diy/contributing/writing-a-${adapter.kind}-plugin/ and the worked example ${PLUGIN_EXAMPLE[adapter.kind]}.`;
}

/**
 * Why a stored conversation of `platformType` has no adapter, when the
 * platform's bundled adapter was removed; undefined for any other platform.
 */
export function removedAdapterReason(platformType: string): string | undefined {
  const adapter = REMOVED_ADAPTERS.find(candidate => candidate.id === platformType);
  return adapter ? removedMessage(adapter) : undefined;
}

export interface RemovedAdapterNotice {
  id: string;
  message: string;
}

/**
 * One notice per removed adapter the environment still configures. A chat
 * plugin installed under the removed adapter's id took its place, so it
 * silences that adapter's notice.
 */
export function removedAdapterNotices(
  env: NodeJS.ProcessEnv,
  installedChatIds: ReadonlySet<string>
): RemovedAdapterNotice[] {
  return REMOVED_ADAPTERS.filter(
    adapter =>
      !installedChatIds.has(adapter.id) && adapter.configured.every(name => Boolean(env[name]))
  ).map(adapter => ({
    id: adapter.id,
    message: `${removedMessage(adapter)} Unset ${'silence' in adapter ? adapter.silence : adapter.configured[0]} to silence this notice.`,
  }));
}
