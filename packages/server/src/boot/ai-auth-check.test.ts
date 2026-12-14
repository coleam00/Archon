import { beforeAll, describe, expect, test } from 'bun:test';
import { buildAgentCredentialMatrix } from '@archon/core';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import { checkAiAuth } from './ai-auth-check';

beforeAll(() => {
  // Boot reads the provider registry, which the server bootstraps before this check.
  registerBuiltinProviders();
  registerCommunityProviders();
});

function warnedProviders(env: Record<string, string>): string[] {
  return checkAiAuth(env)
    .filter(e => e.msg === 'agent_credential_not_checked')
    .map(e => e.fields.provider as string)
    .sort();
}

describe('checkAiAuth', () => {
  test('warns about each agent with no visible credential, and nothing else', () => {
    const events = checkAiAuth({ CODEX_API_KEY: 'sk-codex' });
    expect(events.every(e => e.level === 'warn')).toBe(true);
    const warned = warnedProviders({ CODEX_API_KEY: 'sk-codex' });
    expect(warned).toContain('claude');
    expect(warned).not.toContain('codex');
  });

  test.each([
    ['nothing', {}],
    ['an env key', { CLAUDE_API_KEY: 'sk-claude' }],
    ['the Codex setup pair', { ARCHON_CODEX_ID_TOKEN: 'id', ARCHON_CODEX_ACCESS_TOKEN: 'a' }],
    ['CLAUDE_USE_GLOBAL_AUTH=true', { CLAUDE_USE_GLOBAL_AUTH: 'true' }],
  ])('boot warns about exactly the agents the matrix marks not_checked (%s)', (_name, env) => {
    const notChecked = buildAgentCredentialMatrix([], env)
      .filter(a => a.catalog === 'static' && a.readiness === 'not_checked')
      .map(a => a.id)
      .sort();
    expect(warnedProviders(env)).toEqual(notChecked);
  });

  test('logged fields carry env names, never values', () => {
    const secret = 'id-token-secret-value';
    const events = checkAiAuth({ ARCHON_CODEX_ID_TOKEN: secret, CLAUDE_API_KEY: secret });
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain(secret);
  });
});
