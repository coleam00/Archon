// @archon-test-isolated
import { afterAll, expect, mock, test } from 'bun:test';
import { SqliteAdapter, sqliteDialect } from './adapters/sqlite';

const db = new SqliteAdapter(':memory:');
mock.module('./connection', () => ({
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));

afterAll(async () => {
  await db.close();
});

test('SQLite renames a project and refuses a taken name', async () => {
  const codebases = await import('./codebases');
  const qes = await codebases.createCodebase({
    name: '_git/QUIBIQ%20EDI%20Service',
    default_cwd: '/home/user/code/qes',
  });
  await codebases.createCodebase({ name: 'other', default_cwd: '/home/user/code/other' });

  await expect(codebases.renameCodebase(qes.id, 'other')).rejects.toBeInstanceOf(
    codebases.CodebaseNameTakenError
  );
  expect((await codebases.getCodebase(qes.id))?.name).toBe('_git/QUIBIQ%20EDI%20Service');

  expect((await codebases.renameCodebase(qes.id, 'qes')).project.name).toBe('qes');
});

test('SQLite refuses a name another project uses in a different case', async () => {
  const codebases = await import('./codebases');
  const taken = await codebases.createCodebase({
    name: 'acme api',
    default_cwd: '/home/user/code/acme-api',
  });
  const other = await codebases.createCodebase({ name: 'b', default_cwd: '/home/user/code/b' });

  await expect(codebases.renameCodebase(other.id, 'Acme API')).rejects.toBeInstanceOf(
    codebases.CodebaseNameTakenError
  );
  expect((await codebases.getCodebase(other.id))?.name).toBe('b');

  expect((await codebases.renameCodebase(taken.id, 'Acme API')).project.name).toBe('Acme API');
});

test('the first rename records the identity a row has none of, and later ones keep it', async () => {
  const codebases = await import('./codebases');
  const { id } = await codebases.createCodebase({ name: 'keyless', default_cwd: '/code/keyless' });
  await db.query('UPDATE remote_agent_codebases SET storage_key = NULL WHERE id = $1', [id]);

  expect((await codebases.renameCodebase(id, 'acme/first')).project).toMatchObject({
    name: 'acme/first',
    storage_key: '_local/keyless',
  });
  expect((await codebases.renameCodebase(id, 'acme/second')).project).toMatchObject({
    name: 'acme/second',
    storage_key: '_local/keyless',
  });
});

test('a rename to the same name writes nothing', async () => {
  const codebases = await import('./codebases');
  const { id } = await codebases.createCodebase({ name: 'same', default_cwd: '/code/same' });
  // A write would record the identity and move the time.
  await db.query(
    "UPDATE remote_agent_codebases SET storage_key = NULL, updated_at = '2000-01-01 00:00:00' WHERE id = $1",
    [id]
  );
  const before = await codebases.getCodebase(id);

  expect((await codebases.renameCodebase(id, 'same')).project).toEqual(before!);
  expect(await codebases.getCodebase(id)).toEqual(before);
});

test('a rename of an unknown project names it', async () => {
  const codebases = await import('./codebases');
  const error = await codebases.renameCodebase('missing', 'qes').catch((e: unknown) => e);
  expect(error).toBeInstanceOf(codebases.CodebaseNotFoundError);
  expect(error).toMatchObject({ codebaseId: 'missing' });
});
