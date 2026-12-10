import { describe, expect, test } from 'bun:test';
import { readCodexSetupEnv } from './setup-env';

describe('readCodexSetupEnv', () => {
  test('reads the ARCHON_ names, and leaves the user’s own CODEX_ACCESS_TOKEN beside them alone', () => {
    expect(
      readCodexSetupEnv({
        ARCHON_CODEX_ID_TOKEN: 'new-id',
        ARCHON_CODEX_ACCESS_TOKEN: 'new-access',
        CODEX_ACCESS_TOKEN: 'users-own-codex-token',
      })
    ).toEqual({ idToken: 'new-id', accessToken: 'new-access' });
  });

  test('the old unprefixed names are not read', () => {
    expect(
      readCodexSetupEnv({
        CODEX_ID_TOKEN: 'old-id',
        CODEX_ACCESS_TOKEN: 'old-access',
        CODEX_REFRESH_TOKEN: 'old-rt',
        CODEX_ACCOUNT_ID: 'old-acct',
      })
    ).toEqual({});
  });
});
