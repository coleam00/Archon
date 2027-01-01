// @archon-test-isolated
// @archon-test-postgres
/**
 * What only PostgreSQL can prove about users: its own unique error, raised while another
 * session holds the row, and its `ON CONFLICT` and `NOW()` statements.
 * Opt-in via ARCHON_TEST_PG_URL, which only reaches the server: the test creates and drops
 * its own scratch database. The tests share it, so each uses its own identities.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { getLogLevel, setLogLevel, setLogSink } from '@archon/paths';
import { Pool } from 'pg';
import { lockWaiters } from '../test/lock-waiters';
import type { User } from '../types';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import {
  findOrCreateUserByPlatformIdentity,
  getUserById,
  GithubIdentityConflictError,
  linkGithubIdentity,
  linkPlatformIdentity,
  updateUserGithubProfile,
} from './users';

const logLines: string[] = [];
const inheritedLogLevel = getLogLevel();
setLogLevel('info');
setLogSink(line => logLines.push(line));
afterAll(() => {
  setLogSink(undefined);
  setLogLevel(inheritedLogLevel);
});
beforeEach(() => {
  logLines.length = 0;
});

function logged(event: string): string[] {
  return logLines.filter(line => (JSON.parse(line) as { msg: string }).msg === event);
}

const baseUrl = process.env.ARCHON_TEST_PG_URL;
const inheritedDatabaseUrl = process.env.DATABASE_URL;
const scratchName = `archon_users_${crypto.randomUUID().replaceAll('-', '')}`;
let admin: Pool;

describe.skipIf(!baseUrl)('users on PostgreSQL', () => {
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

  async function usersNamed(displayName: string): Promise<readonly User[]> {
    return (
      await getDatabase().query<User>('SELECT * FROM remote_agent_users WHERE display_name = $1', [
        displayName,
      ])
    ).rows;
  }

  test('identity links enforce ownership and preserve users on explicit moves', async () => {
    const owner = await findOrCreateUserByPlatformIdentity('cli', 'owner');
    const previous = await findOrCreateUserByPlatformIdentity('matrix-chat', 'chat:123', 'Chat');
    const usersBefore = await getDatabase().query('SELECT * FROM remote_agent_users ORDER BY id');

    await linkPlatformIdentity(owner.id, 'matrix-chat', 'new-id', 'New name');
    expect(await findOrCreateUserByPlatformIdentity('matrix-chat', 'new-id')).toEqual(owner);
    await linkPlatformIdentity(owner.id, 'matrix-chat', 'new-id');
    const identity = await getDatabase().query<{ platform_display_name: string }>(
      'SELECT platform_display_name FROM remote_agent_user_identities WHERE platform = $1 AND platform_user_id = $2',
      ['matrix-chat', 'new-id']
    );
    expect(identity.rows[0]?.platform_display_name).toBe('New name');

    await expect(linkPlatformIdentity(owner.id, 'matrix-chat', 'chat:123')).rejects.toThrow(
      `user ${previous.id}; linking it to user ${owner.id} requires moving it`
    );
    expect(await findOrCreateUserByPlatformIdentity('matrix-chat', 'chat:123')).toEqual(previous);
    await linkPlatformIdentity(owner.id, 'matrix-chat', 'chat:123', undefined, true);
    expect(await findOrCreateUserByPlatformIdentity('matrix-chat', 'chat:123')).toEqual(owner);
    expect(await getUserById(previous.id)).toEqual(previous);
    expect(await getUserById(owner.id)).toEqual(owner);

    const competing = await Promise.allSettled([
      linkPlatformIdentity(owner.id, 'matrix', 'raced'),
      linkPlatformIdentity(previous.id, 'matrix', 'raced'),
    ]);
    expect(competing.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const winner = await findOrCreateUserByPlatformIdentity('matrix', 'raced');
    expect([owner.id, previous.id]).toContain(winner.id);
    await Promise.all([
      linkPlatformIdentity(winner.id, 'matrix', 'raced'),
      linkPlatformIdentity(winner.id, 'matrix', 'raced'),
    ]);

    await linkGithubIdentity(owner.id, 'alice');
    await linkGithubIdentity(owner.id, 'alice');
    await expect(linkGithubIdentity(previous.id, 'alice')).rejects.toBeInstanceOf(
      GithubIdentityConflictError
    );
    expect(await findOrCreateUserByPlatformIdentity('github', 'alice')).toEqual(owner);
    expect(
      (await getDatabase().query('SELECT * FROM remote_agent_users ORDER BY id')).rows
    ).toEqual(usersBefore.rows);
  });

  test('a sign-in that loses the creation race returns the winner', async () => {
    const db = getDatabase();
    const inserted = Promise.withResolvers<User>();
    const release = Promise.withResolvers<void>();
    const winning = db.withTransaction(async query => {
      const winner = (
        await query<User>(
          "INSERT INTO remote_agent_users (display_name, role) VALUES ('Winner', 'member') RETURNING *"
        )
      ).rows[0];
      await query(
        "INSERT INTO remote_agent_user_identities (user_id, platform, platform_user_id) VALUES ($1, 'github', 'pg-raced')",
        [winner.id]
      );
      inserted.resolve(winner);
      await release.promise;
    });
    winning.catch(inserted.reject);
    try {
      const winner = await inserted.promise;
      const losing = findOrCreateUserByPlatformIdentity('github', 'pg-raced', 'Loser');
      // The loser saw no identity, and its own insert now waits for the winner to commit.
      await lockWaiters(db, 1);
      release.resolve();
      await winning;
      expect(await losing).toEqual(winner);
    } finally {
      release.resolve();
      await winning;
    }
    expect(await usersNamed('Loser')).toEqual([]);
    expect(logged('user.create_race_recovered')).toHaveLength(1);
  }, 30_000);

  test('a unique error that left no winner is reported without the value it names', async () => {
    const db = getDatabase();
    await db.query('CREATE UNIQUE INDEX one_email ON remote_agent_users(email)');
    try {
      await findOrCreateUserByPlatformIdentity('web', 'pg-first', 'Unique first', 'one@pg.test');
      await expect(
        findOrCreateUserByPlatformIdentity('web', 'pg-second', 'Unique second', 'one@pg.test')
      ).rejects.toMatchObject({ code: '23505', constraint: 'one_email' });
    } finally {
      await db.query('DROP INDEX one_email');
    }
    expect(await usersNamed('Unique second')).toEqual([]);
    expect(logged('user.create_failed_race_recovery_empty')).toHaveLength(1);
    expect(logLines.join('')).not.toContain('one@pg.test');
  });

  test('a sign-in or a GitHub profile fills what is missing and keeps what it does not replace', async () => {
    const { id } = await findOrCreateUserByPlatformIdentity('web', 'pg-fill');
    await findOrCreateUserByPlatformIdentity('web', 'pg-fill', 'Bo', 'bo@pg.test');
    expect(await getUserById(id)).toMatchObject({ display_name: 'Bo', email: 'bo@pg.test' });

    await findOrCreateUserByPlatformIdentity('web', 'pg-fill', 'Other', 'other@pg.test');
    expect(await getUserById(id)).toMatchObject({ display_name: 'Bo', email: 'bo@pg.test' });

    await updateUserGithubProfile(id, { display_name: 'Bo G' });
    expect(await getUserById(id)).toMatchObject({ display_name: 'Bo G', email: 'bo@pg.test' });
  });
});
