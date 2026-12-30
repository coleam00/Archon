/** The built-in bot name, used when config sets no `botName`. */
export const DEFAULT_BOT_NAME = 'Archon';

/** The @mention the GitHub bot answers to. `botName` is the configured name or its default. */
export function resolveGitHubMention(env: NodeJS.ProcessEnv, botName: string): string {
  return env.GITHUB_BOT_MENTION || env.BOT_DISPLAY_NAME || botName;
}
