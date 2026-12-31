// @archon-test-isolated
/**
 * Stored GitHub tokens on a real SQLite database. Only GitHub's refresh call is faked.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { getLogLevel, setLogLevel, setLogSink } from '@archon/paths';
import { redactCredentialValues } from '@archon/paths/credential-redaction';
import { useScratchHomeDatabase } from '../test/scratch-home-database';
import { decryptToken, getEncryptionKey } from '../utils/token-crypto';
import { getDatabase } from './connection';
import type { SaveUserGithubTokenParams } from './user-github-token-store';

process.env.TOKEN_ENCRYPTION_KEY = 'c'.repeat(64);
process.env.GITHUB_APP_CLIENT_ID = 'Iv1.test';

const deviceFlow = await import('../github-auth/device-flow');
const refreshUserToken = mock<typeof deviceFlow.refreshUserToken>(async () => ({
  access_token: 'ghu_refreshed',
  token_type: 'bearer',
  scope: '',
  expires_in: 28800,
  refresh_token: 'ghr_rotated',
  refresh_token_expires_in: 15897600,
}));
mock.module('../github-auth/device-flow', () => ({ ...deviceFlow, refreshUserToken }));

const {
  deleteUserGithubToken,
  getDecryptedAccessToken,
  getUserGithubAuthor,
  getUserGithubTokenRecord,
  saveUserGithubToken,
} = await import('./user-github-token-store');

// The real logger, serialized as it would be written, whatever LOG_LEVEL the run inherited.
const logLines: string[] = [];
const inheritedLogLevel = getLogLevel();
setLogLevel('debug');
setLogSink(line => logLines.push(line));
afterAll(() => {
  setLogSink(undefined);
  setLogLevel(inheritedLogLevel);
});

useScratchHomeDatabase();
beforeEach(() => {
  logLines.length = 0;
  refreshUserToken.mockClear();
});

const inEightHours = (): Date => new Date(Date.now() + 8 * 60 * 60 * 1000);

/** Create the user and store a token for them; the default one has no expiry and no refresh token. */
async function connect(
  userId: string,
  token: Partial<SaveUserGithubTokenParams> = {}
): Promise<void> {
  await getDatabase().query('INSERT INTO remote_agent_users (id) VALUES ($1)', [userId]);
  await saveUserGithubToken({
    userId,
    githubUserId: 1,
    githubLogin: 'first-account',
    accessToken: 'ghu_old',
    ...token,
  });
}

const connectNearExpiry = (userId: string): Promise<void> =>
  connect(userId, {
    refreshToken: 'ghr_old',
    accessTokenExpiresAt: new Date(Date.now() + 60_000),
  });

test('an undisturbed refresh saves the new token pair', async () => {
  await connectNearExpiry('user-plain');

  expect(await getDecryptedAccessToken('user-plain')).toBe('ghu_refreshed');

  const row = await getUserGithubTokenRecord('user-plain');
  const key = getEncryptionKey();
  expect(decryptToken(row?.access_token_encrypted ?? '', key)).toBe('ghu_refreshed');
  expect(decryptToken(row?.refresh_token_encrypted ?? '', key)).toBe('ghr_rotated');
});

for (const replacement of ['disconnect', 'reconnect as another account'] as const) {
  test(`an in-flight refresh preserves a ${replacement}`, async () => {
    const userId = `user-${replacement}`;
    await connectNearExpiry(userId);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    refreshUserToken.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return {
        access_token: 'ghu_stale_grant',
        token_type: 'bearer',
        scope: '',
        expires_in: 28800,
        refresh_token: 'ghr_stale_grant',
        refresh_token_expires_in: 15897600,
      };
    });
    const pending = getDecryptedAccessToken(userId);
    try {
      await entered.promise;
      if (replacement === 'disconnect') {
        await deleteUserGithubToken(userId);
      } else {
        await saveUserGithubToken({
          userId,
          githubUserId: 2,
          githubLogin: 'second-account',
          accessToken: 'ghu_second',
          refreshToken: 'ghr_second',
          accessTokenExpiresAt: inEightHours(),
        });
      }
      const expected = await getUserGithubTokenRecord(userId);
      release.resolve();

      expect(await pending).toBe(replacement === 'disconnect' ? null : 'ghu_second');
      expect(await getUserGithubTokenRecord(userId)).toEqual(expected);
    } finally {
      release.resolve();
      await pending;
    }
  });
}

test('a saved token pair reads back decrypted and is unreadable in the stored row', async () => {
  await connect('user', {
    accessToken: 'ghu_plaintext',
    refreshToken: 'ghr_plaintext',
    accessTokenExpiresAt: inEightHours(),
  });
  expect(await getDecryptedAccessToken('user')).toBe('ghu_plaintext');
  expect(refreshUserToken).not.toHaveBeenCalled();

  const { rows } = await getDatabase().query<{ refresh_token_encrypted: string }>(
    'SELECT * FROM remote_agent_user_github_tokens'
  );
  expect(rows).toHaveLength(1);
  expect(decryptToken(rows[0].refresh_token_encrypted, getEncryptionKey())).toBe('ghr_plaintext');
  expect(JSON.stringify(rows)).not.toContain('plaintext');
});

test('an expired token without a refresh token reads as none', async () => {
  await connect('user', { accessTokenExpiresAt: new Date(Date.now() - 1000) });
  expect((await getUserGithubTokenRecord('user'))?.refresh_token_encrypted).toBeNull();
  expect(await getDecryptedAccessToken('user')).toBeNull();
  expect(refreshUserToken).not.toHaveBeenCalled();
});

test('a token that was read is masked in every later redaction', async () => {
  await connect('user', { accessToken: 'stored-access-token-2468' });
  await getDecryptedAccessToken('user');
  expect(redactCredentialValues('push stored-access-token-2468')).toBe('push [REDACTED]');
});

test('concurrent reads near expiry share one refresh', async () => {
  await connectNearExpiry('user');
  expect(
    await Promise.all([getDecryptedAccessToken('user'), getDecryptedAccessToken('user')])
  ).toEqual(['ghu_refreshed', 'ghu_refreshed']);
  // The refresh token can be used once, so a second call would lose the grant.
  expect(refreshUserToken).toHaveBeenCalledTimes(1);
});

describe('a failed refresh', () => {
  test('returns the token another process saved meanwhile', async () => {
    await connectNearExpiry('user');
    refreshUserToken.mockImplementationOnce(async () => {
      await saveUserGithubToken({
        userId: 'user',
        githubUserId: 1,
        githubLogin: 'first-account',
        accessToken: 'ghu_other_process',
        refreshToken: 'ghr_other_process',
        accessTokenExpiresAt: inEightHours(),
      });
      throw new Error('bad_refresh_token');
    });
    expect(await getDecryptedAccessToken('user')).toBe('ghu_other_process');
  });

  test('reads as none when the stored token is still near expiry', async () => {
    await connectNearExpiry('user');
    refreshUserToken.mockRejectedValueOnce(new Error('bad_refresh_token'));
    expect(await getDecryptedAccessToken('user')).toBeNull();
    expect(refreshUserToken).toHaveBeenCalledTimes(1);
  });
});

test('a refreshed token that cannot be saved is still returned, and never logged', async () => {
  await connectNearExpiry('user');
  const before = await getUserGithubTokenRecord('user');
  await getDatabase().query(
    `CREATE TRIGGER refuse_token BEFORE UPDATE ON remote_agent_user_github_tokens
     BEGIN SELECT RAISE(ABORT, 'token write refused'); END`
  );
  expect(await getDecryptedAccessToken('user')).toBe('ghu_refreshed');
  expect(await getUserGithubTokenRecord('user')).toEqual(before);

  const written = logLines.join('');
  expect(written).toContain('user_github_token.persist_failed');
  for (const token of ['ghu_old', 'ghr_old', 'ghu_refreshed', 'ghr_rotated'])
    expect(written).not.toContain(token);
});

test("the commit author is the asked user's own account", async () => {
  await connect('alice', { githubUserId: 42, githubLogin: 'alice' });
  await connect('bob', { githubUserId: 43, githubLogin: 'bob' });
  expect(await getUserGithubAuthor('alice')).toEqual({
    name: 'alice',
    email: '42+alice@users.noreply.github.com',
  });
  expect(await getUserGithubAuthor('unconnected')).toBeUndefined();
});

test('deleting a token removes that of the asked user only', async () => {
  await connect('user');
  await connect('other', { accessToken: 'ghu_other' });
  await deleteUserGithubToken('user');
  expect(await getUserGithubTokenRecord('user')).toBeNull();
  expect(await getDecryptedAccessToken('user')).toBeNull();
  expect(await getDecryptedAccessToken('other')).toBe('ghu_other');
});
