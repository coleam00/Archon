/**
 * The env key whose value Claude Code gets as `ANTHROPIC_API_KEY` when Archon delivers no
 * stored credential. Free of SDK imports, so `archon setup` can tell the operator which key
 * wins by the rule the provider applies.
 */
export function anthropicApiKeySource(
  env: Readonly<Record<string, string | undefined>>
): 'ANTHROPIC_API_KEY' | 'CLAUDE_API_KEY' | undefined {
  if (env.ANTHROPIC_API_KEY) return 'ANTHROPIC_API_KEY';
  return env.CLAUDE_API_KEY && !env.CLAUDE_CODE_OAUTH_TOKEN ? 'CLAUDE_API_KEY' : undefined;
}
