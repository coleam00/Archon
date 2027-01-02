// @archon-test-isolated
/**
 * Users and their platform identities on a real SQLite database. Every failure is raised by
 * the database itself: by a constraint, a trigger, or a row that is really missing.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { getLogLevel, setLogLevel, setLogSink } from '@archon/paths';
import { useScratchHomeDatabase } from '../test/scratch-home-database';
import type { User } from '../types';
import { getDatabase } from './connection';
import {
  findOrCreateUserByPlatformIdentity,
  findUserByPlatformIdentity,
  getUserById,
  GithubIdentityConflictError,
  linkGithubIdentity,
  linkPlatformIdentity,
  listUsersWithIdentities,
  PlatformIdentityConflictError,
  setUserRole,
  updateUserDisplayName,
  updateUserGithubProfile,
} from './users';

// The real logger, serialized as it would be written, whatever LOG_LEVEL the run inherited.
const logLines: string[] = [];
const inheritedLogLevel = getLogLevel();
setLogLevel('debug');
setLogSink(line => logLines.push(line));
afterAll(() => {
  setLogSink(undefined);
  setLogLevel(inheritedLogLevel);
});
beforeEach(() => {
  logLines.length = 0;
});

interface LogEntry {
  msg: string;
  err?: { message: string };
}

function logged(event: string): LogEntry[] {
  return logLines.map(line => JSON.parse(line) as LogEntry).filter(entry => entry.msg === event);
}

useScratchHomeDatabase();

/** A user as a version before roles wrote it: the role is the column's default. */
async function insertLegacyUser(): Promise<void> {
  await getDatabase().query("INSERT INTO remote_agent_users (id) VALUES ('legacy')");
  await getDatabase().query(
    "INSERT INTO remote_agent_user_identities (user_id, platform, platform_user_id) VALUES ('legacy', 'web', 'legacy-login')"
  );
}

/** From here on the database refuses this kind of write to the identities table. */
async function refuseIdentity(write: 'INSERT' | 'UPDATE'): Promise<void> {
  await getDatabase().query(
    `CREATE TRIGGER refuse_identity BEFORE ${write} ON remote_agent_user_identities
     BEGIN SELECT RAISE(ABORT, 'identity write refused'); END`
  );
}

/** Delete the user but keep its identities, which the foreign key normally prevents. */
async function orphanIdentitiesOf(userId: string): Promise<void> {
  await getDatabase().query('PRAGMA foreign_keys = OFF');
  await getDatabase().query('DELETE FROM remote_agent_users WHERE id = $1', [userId]);
  await getDatabase().query('PRAGMA foreign_keys = ON');
}

/** Per platform user id: the name on its user and the name on the identity itself. */
async function storedNames(): Promise<Record<string, [string | null, string | null]>> {
  return Object.fromEntries(
    (await listUsersWithIdentities()).flatMap(user =>
      user.identities.map(identity => [
        identity.platform_user_id,
        [user.display_name, identity.platform_display_name],
      ])
    )
  );
}

test('older writers retain admin and identity resolution preserves the stored role', async () => {
  await insertLegacyUser();
  expect((await getUserById('legacy'))?.role).toBe('admin');
  expect((await findOrCreateUserByPlatformIdentity('web', 'legacy-login', 'Legacy'))?.role).toBe(
    'admin'
  );
});

test('first-seen identities create members', async () => {
  const user = await findOrCreateUserByPlatformIdentity('slack', 'new-login', 'New');
  expect(user.role).toBe('member');
  expect((await getUserById(user.id))?.role).toBe('member');
});

test('role management persists changes and lists all identities including users without one', async () => {
  await insertLegacyUser();
  await getDatabase().query(
    "INSERT INTO remote_agent_users (id, updated_at) VALUES ('unlinked', '2000-01-01')",
    []
  );
  await setUserRole('unlinked', 'member');
  const promoted = await getUserById('unlinked');
  expect(promoted?.role).toBe('member');
  expect(new Date(promoted?.updated_at ?? '').getFullYear()).toBeGreaterThan(2000);
  await setUserRole('legacy', 'member');
  expect((await findOrCreateUserByPlatformIdentity('web', 'legacy-login')).role).toBe('member');
  await getDatabase().query(
    "INSERT INTO remote_agent_user_identities (user_id, platform, platform_user_id) VALUES ('legacy', 'github', 'legacy-gh')",
    []
  );
  const users = await listUsersWithIdentities();
  expect(
    users.find(user => user.id === 'legacy')?.identities.map(identity => identity.platform)
  ).toEqual(['github', 'web']);
  expect(users.find(user => user.id === 'unlinked')?.identities).toEqual([]);
  await expect(setUserRole('missing', 'admin')).rejects.toThrow('Unknown user id: missing');
});

test('link, relink and move preserve users and their roles', async () => {
  const owner = await findOrCreateUserByPlatformIdentity('cli', 'owner');
  const previous = await findOrCreateUserByPlatformIdentity('matrix-chat', 'chat:123', 'Chat');
  await linkPlatformIdentity(owner.id, 'matrix-chat', 'new-id', 'New name');
  expect(await findOrCreateUserByPlatformIdentity('matrix-chat', 'new-id')).toEqual(owner);
  await linkPlatformIdentity(owner.id, 'matrix-chat', 'new-id');
  const unchanged = await getDatabase().query<{ platform_display_name: string }>(
    "SELECT platform_display_name FROM remote_agent_user_identities WHERE platform_user_id = 'new-id'",
    []
  );
  expect(unchanged.rows[0]?.platform_display_name).toBe('New name');
  await expect(linkPlatformIdentity(owner.id, 'matrix-chat', 'chat:123')).rejects.toThrow(
    `user ${previous.id}; linking it to user ${owner.id} requires moving it`
  );
  expect((await findOrCreateUserByPlatformIdentity('matrix-chat', 'chat:123')).id).toBe(
    previous.id
  );
  await linkPlatformIdentity(owner.id, 'matrix-chat', 'chat:123', undefined, true);
  expect((await findOrCreateUserByPlatformIdentity('matrix-chat', 'chat:123')).id).toBe(owner.id);
  expect(await getUserById(previous.id)).toEqual(previous);
  expect(await getUserById(owner.id)).toEqual(owner);
});

test('concurrent links select one owner and refuse the other', async () => {
  const first = await findOrCreateUserByPlatformIdentity('cli', 'first');
  const second = await findOrCreateUserByPlatformIdentity('cli', 'second');
  const results = await Promise.allSettled([
    linkPlatformIdentity(first.id, 'matrix', 'raced'),
    linkPlatformIdentity(second.id, 'matrix', 'raced'),
  ]);
  expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  const winner = await findOrCreateUserByPlatformIdentity('matrix', 'raced');
  expect([first.id, second.id]).toContain(winner.id);
  await Promise.all([
    linkPlatformIdentity(winner.id, 'matrix', 'raced'),
    linkPlatformIdentity(winner.id, 'matrix', 'raced'),
  ]);
});

test('GitHub connect links and relinks without moving a contested identity', async () => {
  const user = await findOrCreateUserByPlatformIdentity('cli', 'github-owner');
  const other = await findOrCreateUserByPlatformIdentity('cli', 'github-other');
  await linkGithubIdentity(user.id, 'alice');
  await linkGithubIdentity(user.id, 'alice');
  expect((await findOrCreateUserByPlatformIdentity('github', 'alice')).id).toBe(user.id);
  await expect(linkGithubIdentity(other.id, 'alice')).rejects.toBeInstanceOf(
    GithubIdentityConflictError
  );
  expect((await findOrCreateUserByPlatformIdentity('github', 'alice')).id).toBe(user.id);
});

test('a sign-in fills a missing email and never replaces one already there', async () => {
  const created = await findOrCreateUserByPlatformIdentity('web', 'ana', 'Ana', 'ana@example.test');
  expect(created).toMatchObject({ display_name: 'Ana', email: 'ana@example.test' });

  // Mapped before the email was known, as a trusted header maps a person: the next sign-in fills it.
  const unnamed = await findOrCreateUserByPlatformIdentity('web', 'bo');
  const other = await findOrCreateUserByPlatformIdentity('web', 'cy');
  await findOrCreateUserByPlatformIdentity('web', 'bo', 'Bo', 'bo@example.test');
  expect(await getUserById(unnamed.id)).toMatchObject({
    display_name: 'Bo',
    email: 'bo@example.test',
  });
  expect(await getUserById(created.id)).toEqual(created);
  expect(await getUserById(other.id)).toEqual(other);

  // A GitHub profile's email stays.
  await updateUserGithubProfile(created.id, { email: 'ana@github.example' });
  await findOrCreateUserByPlatformIdentity('web', 'ana', 'Ana', 'ana@example.test');
  expect((await getUserById(created.id))?.email).toBe('ana@github.example');
});

test.each(['telegram', 'matrix-chat'])(
  'a new %s identity creates one user, and the next sign-in returns it',
  async platform => {
    const created = await findOrCreateUserByPlatformIdentity(platform, '7654321', 'Bob');
    expect(created).toMatchObject({ display_name: 'Bob', email: null, role: 'member' });
    expect(logged('user.create_started')).toMatchObject([{ platform }]);
    expect(logged('user.create_completed')).toMatchObject([{ userId: created.id, platform }]);

    // Without a name, so that this sign-in cannot fill one the create failed to store.
    expect(await findOrCreateUserByPlatformIdentity(platform, '7654321')).toEqual(created);
    expect(await listUsersWithIdentities()).toEqual([
      {
        ...created,
        identities: [
          expect.objectContaining({
            user_id: created.id,
            platform,
            platform_user_id: '7654321',
            platform_display_name: 'Bob',
          }),
        ],
      },
    ]);
  }
);

test('an unknown user id reads as null', async () => {
  await findOrCreateUserByPlatformIdentity('cli', 'someone');
  expect(await getUserById('user-missing')).toBeNull();
});

test('finding a user by identity returns the mapped user and never creates one', async () => {
  expect(await findUserByPlatformIdentity('cli', 'known')).toBeNull();
  expect(await listUsersWithIdentities()).toEqual([]);

  const known = await findOrCreateUserByPlatformIdentity('cli', 'known');
  await findOrCreateUserByPlatformIdentity('cli', 'other');
  expect(await findUserByPlatformIdentity('cli', 'known')).toEqual(known);
  expect(await findUserByPlatformIdentity('web', 'known')).toBeNull();
});

test('an invalid platform is refused and nothing is stored', async () => {
  const user = await findOrCreateUserByPlatformIdentity('cli', 'owner');
  const before = await listUsersWithIdentities();
  await expect(findOrCreateUserByPlatformIdentity('invalid_platform', 'id')).rejects.toThrow();
  await expect(linkPlatformIdentity(user.id, 'invalid_platform', 'id')).rejects.toThrow();
  expect(await listUsersWithIdentities()).toEqual(before);
});

describe('a sign-in with a name', () => {
  test.each([
    { missing: 'both names', user: null, identity: null, stored: ['Alice', 'Alice'] },
    { missing: "only the user's", user: null, identity: 'Kept', stored: ['Alice', 'Kept'] },
    { missing: "only the identity's", user: 'Kept', identity: null, stored: ['Kept', 'Alice'] },
    { missing: 'neither', user: 'Kept', identity: 'Kept too', stored: ['Kept', 'Kept too'] },
  ] as const)('fills only what is missing: $missing', async ({ user, identity, stored }) => {
    const { id } = await findOrCreateUserByPlatformIdentity('slack', 'U123');
    await linkPlatformIdentity(id, 'web', 'same-user');
    await findOrCreateUserByPlatformIdentity('slack', 'other-user');
    await getDatabase().query('UPDATE remote_agent_users SET display_name = $1 WHERE id = $2', [
      user,
      id,
    ]);
    await getDatabase().query(
      "UPDATE remote_agent_user_identities SET platform_display_name = $1 WHERE platform_user_id = 'U123'",
      [identity]
    );

    await findOrCreateUserByPlatformIdentity('slack', 'U123', 'Alice');

    expect(await storedNames()).toEqual({
      U123: [...stored],
      'same-user': [stored[0], null],
      'other-user': [null, null],
    });
  });

  test('succeeds when the name cannot be saved', async () => {
    const user = await findOrCreateUserByPlatformIdentity('slack', 'U123');
    await refuseIdentity('UPDATE');
    expect(await findOrCreateUserByPlatformIdentity('slack', 'U123', 'Alice')).toEqual(user);
    expect(logged('user.profile_backfill_failed')).toMatchObject([
      { userId: user.id, err: { message: 'identity write refused' } },
    ]);
    expect(await storedNames()).toEqual({ U123: [null, null] });
  });
});

describe('creating a user', () => {
  test('two sign-ins racing on one new identity both get the winner', async () => {
    const [first, second] = await Promise.all([
      findOrCreateUserByPlatformIdentity('github', 'raced', 'First'),
      findOrCreateUserByPlatformIdentity('github', 'raced', 'Second'),
    ]);
    expect(second).toEqual(first);
    // The loser's user row was rolled back with its refused identity.
    expect((await listUsersWithIdentities()).map(user => user.id)).toEqual([first.id]);
    expect(logged('user.create_race_recovered')).toMatchObject([
      { userId: first.id, platform: 'github' },
    ]);
  });

  test('another database error is reported, not treated as a lost race', async () => {
    await refuseIdentity('INSERT');
    await expect(findOrCreateUserByPlatformIdentity('slack', 'U999')).rejects.toThrow(
      'identity write refused'
    );
    expect(await listUsersWithIdentities()).toEqual([]);
    expect(logged('user.create_failed')).toMatchObject([
      { platform: 'slack', err: { message: 'identity write refused' } },
    ]);
    expect(logged('user.create_race_recovered')).toEqual([]);
    expect(logged('user.create_failed_race_recovery_empty')).toEqual([]);
  });

  test('a unique error that left no winner is reported', async () => {
    await getDatabase().query('CREATE UNIQUE INDEX one_name ON remote_agent_users(display_name)');
    const taken = await findOrCreateUserByPlatformIdentity('slack', 'U1', 'Alice');
    await expect(findOrCreateUserByPlatformIdentity('slack', 'U2', 'Alice')).rejects.toThrow(
      'UNIQUE constraint failed'
    );
    expect(logged('user.create_failed_race_recovery_empty')).toHaveLength(1);
    expect((await listUsersWithIdentities()).map(user => user.id)).toEqual([taken.id]);
  });
});

test('an identity whose user is gone reads as null, and the next sign-in repairs it', async () => {
  const other = await findOrCreateUserByPlatformIdentity('slack', 'other-user');
  const gone = await findOrCreateUserByPlatformIdentity('slack', 'U123', 'Kept');
  await orphanIdentitiesOf(gone.id);
  expect(await findUserByPlatformIdentity('slack', 'U123')).toBeNull();
  expect((await listUsersWithIdentities()).map(user => user.id)).toEqual([other.id]);

  const repaired = await findOrCreateUserByPlatformIdentity('slack', 'U123', 'Carol');

  expect(repaired).toMatchObject({ display_name: 'Carol', role: 'member' });
  expect(repaired.id).not.toBe(gone.id);
  expect(await findOrCreateUserByPlatformIdentity('slack', 'U123')).toEqual(repaired);
  expect(await storedNames()).toEqual({
    U123: ['Carol', 'Kept'],
    'other-user': [null, null],
  });
  expect(logged('user.identity_orphan_repair_started')).toMatchObject([{ platform: 'slack' }]);
  expect(logged('user.identity_orphan_repair_completed')).toMatchObject([
    { userId: repaired.id, platform: 'slack' },
  ]);
});

describe('profile updates', () => {
  let user: User;
  let other: User;

  beforeEach(async () => {
    user = await findOrCreateUserByPlatformIdentity('web', 'ana', 'Ana', 'ana@example.test');
    other = await findOrCreateUserByPlatformIdentity('web', 'bo', 'Bo', 'bo@example.test');
    await getDatabase().query("UPDATE remote_agent_users SET updated_at = '2000-01-01'");
  });

  test('a new display name is stored for that user only, with the time', async () => {
    await updateUserDisplayName(user.id, 'New name');
    const stored = await getUserById(user.id);
    expect(stored).toMatchObject({ display_name: 'New name', email: 'ana@example.test' });
    expect(new Date(stored?.updated_at ?? '').getFullYear()).toBeGreaterThan(2000);
    expect(await getUserById(other.id)).toMatchObject({
      display_name: 'Bo',
      updated_at: '2000-01-01',
    });
  });

  test('a GitHub profile replaces the fields it has and keeps the others', async () => {
    await updateUserGithubProfile(user.id, { display_name: 'Ana G', email: 'ana@github.example' });
    const both = { display_name: 'Ana G', email: 'ana@github.example' };
    expect(await getUserById(user.id)).toMatchObject(both);

    await updateUserGithubProfile(user.id, { email: null });
    expect(await getUserById(user.id)).toMatchObject(both);

    await updateUserGithubProfile(user.id, { display_name: 'Ana H' });
    expect(await getUserById(user.id)).toMatchObject({ ...both, display_name: 'Ana H' });
    expect(await getUserById(other.id)).toMatchObject({
      display_name: 'Bo',
      email: 'bo@example.test',
    });
  });
});

describe('linking an identity', () => {
  test('to an unknown user is refused and stores nothing', async () => {
    await expect(linkPlatformIdentity('missing', 'matrix', 'id')).rejects.toThrow(
      'Unknown user id: missing'
    );
    expect(await findUserByPlatformIdentity('matrix', 'id')).toBeNull();
  });

  test('that another user owns is refused, names both users, and changes nothing', async () => {
    const owner = await findOrCreateUserByPlatformIdentity('slack', 'U123', 'Owner');
    const user = await findOrCreateUserByPlatformIdentity('cli', 'user');
    const before = await listUsersWithIdentities();
    await expect(linkPlatformIdentity(user.id, 'slack', 'U123', 'Taken')).rejects.toEqual(
      new PlatformIdentityConflictError('slack', 'U123', owner.id, user.id)
    );
    expect(await listUsersWithIdentities()).toEqual(before);
  });

  test('reports a database error and stores nothing', async () => {
    const user = await findOrCreateUserByPlatformIdentity('cli', 'user');
    await refuseIdentity('INSERT');
    await expect(linkPlatformIdentity(user.id, 'matrix', 'id')).rejects.toThrow(
      'identity write refused'
    );
    expect(await findUserByPlatformIdentity('matrix', 'id')).toBeNull();
  });

  test('fails when the conflicting identity disappears before its owner is read', async () => {
    await findOrCreateUserByPlatformIdentity('matrix', 'id');
    const user = await findOrCreateUserByPlatformIdentity('cli', 'user');
    // Refuses the write as a conflict would, and removes the identity it conflicted with.
    await getDatabase().query(
      `CREATE TRIGGER identity_disappears BEFORE INSERT ON remote_agent_user_identities
       BEGIN
         DELETE FROM remote_agent_user_identities
          WHERE platform = NEW.platform AND platform_user_id = NEW.platform_user_id;
         SELECT RAISE(IGNORE);
       END`
    );
    await expect(linkPlatformIdentity(user.id, 'matrix', 'id')).rejects.toThrow(
      'Identity disappeared while linking'
    );
  });

  test('of GitHub that another user owns fails without carrying the login', async () => {
    await linkGithubIdentity(
      (await findOrCreateUserByPlatformIdentity('cli', 'owner')).id,
      'alice'
    );
    const user = await findOrCreateUserByPlatformIdentity('cli', 'user');
    const conflict: unknown = await linkGithubIdentity(user.id, 'alice').catch(
      (err: unknown) => err
    );
    expect(conflict).toBeInstanceOf(GithubIdentityConflictError);
    // Callers show and log this error, so it must not carry the login.
    expect(
      JSON.stringify({ ...(conflict as object), message: (conflict as Error).message })
    ).not.toContain('alice');
  });

  test('logs the previous owner only when ownership moved', async () => {
    const previous = await findOrCreateUserByPlatformIdentity('slack', 'U123');
    const user = await findOrCreateUserByPlatformIdentity('cli', 'user');
    await linkPlatformIdentity(user.id, 'slack', 'U123', undefined, true);
    await linkPlatformIdentity(user.id, 'slack', 'U123', undefined, true);
    const [moved, relinked] = logged('user.identity_linked');
    expect(moved).toMatchObject({
      userId: user.id,
      platform: 'slack',
      previousUserId: previous.id,
    });
    expect(relinked).toMatchObject({ userId: user.id, platform: 'slack' });
    expect(relinked).not.toHaveProperty('previousUserId');
  });
});

test('no log line carries a login, a name or an email', async () => {
  const signIn = (): Promise<User> =>
    findOrCreateUserByPlatformIdentity(
      'github',
      'private-login',
      'Private Name',
      'private@example.test'
    );
  // A lost race, a repair, a move and a relink, a failed fill of the missing name, and a failed
  // create.
  const [user] = await Promise.all([signIn(), signIn()]);
  await orphanIdentitiesOf(user.id);
  await signIn();
  await getDatabase().query("INSERT INTO remote_agent_users (id) VALUES ('new-owner')");
  await linkPlatformIdentity('new-owner', 'github', 'private-login', 'Private Name', true);
  await linkGithubIdentity('new-owner', 'private-login');
  await getDatabase().query('UPDATE remote_agent_user_identities SET platform_display_name = NULL');
  await refuseIdentity('UPDATE');
  await signIn();
  await getDatabase().query('DELETE FROM remote_agent_users');
  await getDatabase().query('DROP TRIGGER refuse_identity');
  await refuseIdentity('INSERT');
  await expect(signIn()).rejects.toThrow('identity write refused');

  for (const event of [
    'user.create_completed',
    'user.create_race_recovered',
    'user.identity_orphan_repair_completed',
    'user.profile_backfill_failed',
    'user.create_failed',
  ])
    expect(logged(event)).toHaveLength(1);
  expect(logged('user.identity_linked')).toHaveLength(2);
  const written = logLines.join('');
  for (const value of ['private-login', 'Private Name', 'private@example.test'])
    expect(written).not.toContain(value);
});
