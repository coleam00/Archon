// @archon-test-isolated
// @archon-test-postgres
/**
 * Where a stored GitHub token reads back differently on PostgreSQL: a BIGINT account id
 * arrives as a string and timestamps as `Date`.
 * Opt-in via ARCHON_TEST_PG_URL, which only reaches the server: the test creates and drops
 * its own scratch database.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { Pool } from 'pg';
import { closeDatabase, getDatabase, resetDatabase } from './connection';

process.env.TOKEN_ENCRYPTION_KEY = 'd'.repeat(64);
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
  getDecryptedAccessToken,
  getUserGithubAuthor,
  getUserGithubTokenRecord,
  saveUserGithubToken,
} = await import('./user-github-token-store');

const baseUrl = process.env.ARCHON_TEST_PG_URL;
const inheritedDatabaseUrl = process.env.DATABASE_URL;
const scratchName = `archon_github_tokens_${crypto.randomUUID().replaceAll('-', '')}`;
let admin: Pool;

describe.skipIf(!baseUrl)('GitHub tokens on PostgreSQL', () => {
  beforeAll(async () => {
    admin = new Pool({ connectionString: baseUrl });
    await admin.query(`CREATE DATABASE "${scratchName}"`);
    const url = new URL(baseUrl!);
    url.pathname = `/${scratchName}`;
    process.env.DATABASE_URL = url.toString();
    resetDatabase();
    await getDatabase().query('SELECT 1');
  }, 120000);

  afterAll(async () => {
    await closeDatabase();
    if (inheritedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = inheritedDatabaseUrl;
    await admin.query(`DROP DATABASE IF EXISTS "${scratchName}" WITH (FORCE)`);
    await admin.end();
  }, 120000);

  async function insertUser(): Promise<string> {
    const { rows } = await getDatabase().query<{ id: string }>(
      'INSERT INTO remote_agent_users DEFAULT VALUES RETURNING id'
    );
    return rows[0].id;
  }

  test('an account id above 32 bits reads back as a number, and a second save replaces the first', async () => {
    const userId = await insertUser();
    const account = { userId, githubUserId: 5_000_000_000, githubLogin: 'alice' };
    await saveUserGithubToken({ ...account, accessToken: 'ghu_first' });
    expect(await getUserGithubTokenRecord(userId)).toMatchObject({
      github_user_id: 5_000_000_000,
      github_login: 'alice',
    });
    expect(await getUserGithubAuthor(userId)).toEqual({
      name: 'alice',
      email: '5000000000+alice@users.noreply.github.com',
    });

    await saveUserGithubToken({
      userId,
      githubUserId: 5_000_000_001,
      githubLogin: 'alice-two',
      accessToken: 'ghu_second',
    });
    expect(await getUserGithubTokenRecord(userId)).toMatchObject({
      github_user_id: 5_000_000_001,
      github_login: 'alice-two',
    });
    expect(await getDecryptedAccessToken(userId)).toBe('ghu_second');
  });

  test('a token near expiry is refreshed once and the saved pair serves the next read', async () => {
    const userId = await insertUser();
    await saveUserGithubToken({
      userId,
      githubUserId: 1,
      githubLogin: 'bob',
      accessToken: 'ghu_old',
      refreshToken: 'ghr_old',
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
    });
    expect(await getDecryptedAccessToken(userId)).toBe('ghu_refreshed');
    expect(await getDecryptedAccessToken(userId)).toBe('ghu_refreshed');
    expect(refreshUserToken.mock.calls).toEqual([['Iv1.test', 'ghr_old']]);
  });
});
