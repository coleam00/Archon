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

  test('the ARCHON_CODEX_* setup pair alone boots Codex', () => {
    const check = checkAiAuth(
      { ...NO_CLAUDE, ARCHON_CODEX_ID_TOKEN: 'id', ARCHON_CODEX_ACCESS_TOKEN: 'access' },
      '/env'
    );
    expect(check.exit).toBe(false);
    expect(check.events.map(e => e.msg)).not.toContain('codex_credentials_missing');
  });

  test('logged fields carry env names, never values', () => {
    const secret = 'id-token-secret-value';
    const { events } = checkAiAuth({ ...NO_CLAUDE, ARCHON_CODEX_ID_TOKEN: secret }, '/env');
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain(secret);
  });
});
