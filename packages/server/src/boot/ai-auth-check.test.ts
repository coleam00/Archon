import { describe, expect, test } from 'bun:test';
import { checkAiAuth } from './ai-auth-check';

// Global auth set to 'false' so the Claude posture rests on credential names alone.
const NO_CLAUDE = { CLAUDE_USE_GLOBAL_AUTH: 'false' };

describe('checkAiAuth', () => {
  test('a Codex-only install boots', () => {
    const check = checkAiAuth({ ...NO_CLAUDE, CODEX_API_KEY: 'sk-codex' }, '/env');
    expect(check.exit).toBe(false);
  });

  test('no provider credential exits', () => {
    expect(checkAiAuth(NO_CLAUDE, '/env').exit).toBe(true);
  });

  test.each([
    ['ARCHON_CODEX_ID_TOKEN', undefined],
    ['CODEX_ID_TOKEN', 'codex_setup_env_deprecated'],
  ])('logged fields carry env names, never values (%s)', (name, expectedEvent) => {
    const secret = 'id-token-secret-value';
    const { events } = checkAiAuth({ ...NO_CLAUDE, [name]: secret }, '/env');
    expect(events.length).toBeGreaterThan(0);
    if (expectedEvent) expect(events.map(e => e.msg)).toContain(expectedEvent);
    expect(JSON.stringify(events)).not.toContain(secret);
  });
});
