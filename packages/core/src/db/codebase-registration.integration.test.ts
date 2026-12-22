// @archon-test-isolated
import { Database } from 'bun:sqlite';
import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { SqliteAdapter, sqliteDialect } from './adapters/sqlite';

const root = await mkdtemp(join(tmpdir(), 'archon-registration-'));
const path = join(root, 'registry.sqlite');
const databases = [new SqliteAdapter(path), new SqliteAdapter(path)];
// The two connections share one event loop: with a zero busy timeout a blocked claim waits
// in the adapter's async backoff instead of stopping the lock holder from committing.
for (const db of databases) await db.query('PRAGMA busy_timeout = 0');
let connection = 0;
mock.module('./connection', () => ({
  pool: databases[0],
  getDatabase: () => databases[connection++ % databases.length],
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));
const { createCodebase, createManagedCodebase, listCodebases, withRegistrationLock } = await import(
  './codebases'
);
const { removeCheckoutUnlessRegistered } = await import(
  '../services/project-registration-identity'
);

afterAll(async () => {
  for (const db of databases) await db.close();
  await removeTempTree(root);
});

afterEach(async () => {
  await databases[0].query('DELETE FROM remote_agent_codebases');
});

for (const kind of ['folder', 'repo'] as const) {
  test(`independent SQLite connections cannot claim the same ${kind} storage`, async () => {
    const results = await Promise.allSettled([
      createCodebase({ name: `${kind}-My App`, default_cwd: '/first/api', kind }),
      createCodebase({ name: `${kind}-my-app`, default_cwd: '/second/api', kind }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(result => result.status === 'rejected');
    expect(rejected?.status === 'rejected' && String(rejected.reason)).toContain('storage');
  });
}

test('independent forge claims allocate separate managed roots', async () => {
  const projects = await Promise.all([
    createManagedCodebase({
      name: 'acme/api',
      default_cwd: '/first',
      repository_url: 'https://github.com/acme/api',
    }),
    createManagedCodebase({
      name: 'acme/api',
      default_cwd: '/second',
      repository_url: 'https://gitlab.example/acme/api',
    }),
  ]);
  expect(new Set(projects.map(project => project.name)).size).toBe(2);
  expect(new Set(projects.map(project => project.default_cwd)).size).toBe(2);
  expect(await listCodebases()).toHaveLength(2);
});

test('concurrent registrations with distinct names cannot claim the same remote', async () => {
  const results = await Promise.allSettled([
    createCodebase({
      name: 'acme/production',
      default_cwd: '/production',
      repository_url: 'https://github.com/acme/app.git',
    }),
    createCodebase({
      name: 'acme/development',
      default_cwd: '/development',
      repository_url: 'git@github.com:acme/app.git',
    }),
  ]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  const rejected = results.find(result => result.status === 'rejected');
  expect(rejected?.status === 'rejected' && String(rejected.reason)).toContain('worktrees');
});

test('checkout cleanup lets another connection write while it removes the checkout', async () => {
  const checkout = join(root, 'checkout');
  await mkdir(checkout);
  const contender = new Database(path);
  try {
    contender.run('PRAGMA busy_timeout = 0');
    const remove = mock(async (detached: string) => {
      expect(() =>
        contender.run('UPDATE remote_agent_codebases SET name = name WHERE 1 = 0')
      ).not.toThrow();
      expect(detached).not.toBe(checkout);
      await expect(access(checkout)).rejects.toMatchObject({ code: 'ENOENT' });
      await rm(detached, { recursive: true });
    });
    await removeCheckoutUnlessRegistered({ withRegistrationLock }, checkout, remove);
    expect(remove).toHaveBeenCalledTimes(1);
  } finally {
    contender.close();
  }
});

test('checkout cleanup leaves a checkout registered on another connection', async () => {
  const checkout = join(root, 'registered');
  await mkdir(checkout);
  await createCodebase({ name: 'owner', kind: 'folder', default_cwd: checkout });
  const remove = mock(async () => {});
  await removeCheckoutUnlessRegistered({ withRegistrationLock }, checkout, remove);
  expect(remove).not.toHaveBeenCalled();
  await access(checkout);
});
