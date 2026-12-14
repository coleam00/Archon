// @archon-test-isolated
import { afterAll, expect, mock, test } from 'bun:test';
import { SqliteAdapter, sqliteDialect } from './adapters/sqlite';

process.env.TOKEN_ENCRYPTION_KEY = 'c'.repeat(64);
process.env.GITHUB_APP_CLIENT_ID = 'Iv1.test';

const db = new SqliteAdapter(':memory:');
const connection = await import('./connection');
mock.module('./connection', () => ({
  ...connection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
}));

const refreshUserToken = mock(async () => ({
  access_token: 'ghu_refreshed',
  token_type: 'bearer',
  scope: '',
  expires_in: 28800,
  refresh_token: 'ghr_rotated',
  refresh_token_expires_in: 15897600,
}));
const deviceFlow = await import('../github-auth/device-flow');
mock.module('../github-auth/device-flow', () => ({ ...deviceFlow, refreshUserToken }));

const {
  getDecryptedAccessToken,
  getUserGithubTokenRecord,
  saveUserGithubToken,
  deleteUserGithubToken,
} = await import('./user-github-token-store');
const { decryptToken, getEncryptionKey } = await import('../utils/token-crypto');
afterAll(async () => await db.close());

async function connectNearExpiry(userId: string): Promise<void> {
  await db.query('INSERT INTO remote_agent_users (id) VALUES ($1)', [userId]);
  await saveUserGithubToken({
    userId,
    githubUserId: 1,
    githubLogin: 'first-account',
    accessToken: 'ghu_old',
    refreshToken: 'ghr_old',
    accessTokenExpiresAt: new Date(Date.now() + 60_000),
  });
}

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
          accessTokenExpiresAt: new Date(Date.now() + 8 * 60 * 60 * 1000),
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
