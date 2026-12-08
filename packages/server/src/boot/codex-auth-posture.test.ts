import { describe, expect, test } from 'bun:test';
import { hasCodexBootAuth } from './codex-auth-posture';

describe('hasCodexBootAuth', () => {
  test('the ARCHON_CODEX_* setup pair counts as Codex credentials', () => {
    expect(
      hasCodexBootAuth({ ARCHON_CODEX_ID_TOKEN: 'id', ARCHON_CODEX_ACCESS_TOKEN: 'access' })
    ).toBe(true);
  });

  test('the old unprefixed setup names do not count', () => {
    expect(
      hasCodexBootAuth({
        CODEX_ID_TOKEN: 'id',
        CODEX_ACCESS_TOKEN: 'access',
        CODEX_REFRESH_TOKEN: 'rt',
        CODEX_ACCOUNT_ID: 'acct',
      })
    ).toBe(false);
  });

  test('a lone CODEX_ACCESS_TOKEN is the user’s Codex auth, not Archon setup credentials', () => {
    expect(hasCodexBootAuth({ CODEX_ACCESS_TOKEN: 'users-own' })).toBe(false);
  });

  test('CODEX_API_KEY alone counts, as Codex reads it', () => {
    expect(hasCodexBootAuth({ CODEX_API_KEY: 'sk-codex' })).toBe(true);
  });
});
