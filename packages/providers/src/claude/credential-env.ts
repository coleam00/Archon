/**
 * Which env credential Claude gets when Archon delivers no stored one. Free of SDK imports,
 * so `archon setup` can tell the operator which one wins by the rule the provider applies.
 */

/** The env key whose value Claude Code gets as `ANTHROPIC_API_KEY`. */
export function anthropicApiKeySource(
  env: Readonly<Record<string, string | undefined>>
): 'ANTHROPIC_API_KEY' | 'CLAUDE_API_KEY' | undefined {
  if (env.ANTHROPIC_API_KEY) return 'ANTHROPIC_API_KEY';
  return env.CLAUDE_API_KEY && !env.CLAUDE_CODE_OAUTH_TOKEN ? 'CLAUDE_API_KEY' : undefined;
}

/**
 * The env key whose credential Claude uses, or undefined when none of the three is set and
 * Claude uses its own login. `ANTHROPIC_API_KEY` before `CLAUDE_CODE_OAUTH_TOKEN` is Claude
 * Code's own order (https://code.claude.com/docs/en/authentication, "Authentication
 * precedence"); `credential-authority.boundary.test.ts` checks it against the real binary.
 * `ANTHROPIC_AUTH_TOKEN` and the cloud selectors are not covered.
 */
export function claudeEnvCredential(
  env: Readonly<Record<string, string | undefined>>
): 'ANTHROPIC_API_KEY' | 'CLAUDE_API_KEY' | 'CLAUDE_CODE_OAUTH_TOKEN' | undefined {
  return (
    anthropicApiKeySource(env) ??
    (env.CLAUDE_CODE_OAUTH_TOKEN ? 'CLAUDE_CODE_OAUTH_TOKEN' : undefined)
  );
}
