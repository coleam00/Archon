// @archon-test-isolated
/**
 * Which credential a project spends for a vendor, on a real SQLite store: the project's
 * default, else the install's, else a refusal when credentials are stored but none is
 * chosen, else the provider's own login. A chosen credential that is gone refuses and
 * never falls back.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { SqliteAdapter, sqliteDialect } from '../db/adapters/sqlite';

process.env.TOKEN_ENCRYPTION_KEY = 'd'.repeat(64);
const root = await mkdtemp(join(tmpdir(), 'archon-credential-selection-'));
const savedHome = process.env.ARCHON_HOME;
process.env.ARCHON_HOME = join(root, 'home');

const db = new SqliteAdapter(':memory:');
const connection = await import('../db/connection');
mock.module('../db/connection', () => ({
  ...connection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
}));

const store = await import('../db/named-credentials');
const { installCredentialKinds, projectKeyOfCodebase, readCredentialChoices, selectCredential } =
  await import('./selection');
afterAll(async () => {
  await db.close();
  if (savedHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = savedHome;
  await removeTempTree(root);
});

beforeEach(async () => {
  await db.query('DELETE FROM remote_agent_credentials', []);
  await db.query('DELETE FROM remote_agent_credential_defaults', []);
});

const PROJECT = 'acme/app';

async function stored(vendor: string, name: string): Promise<string> {
  await store.saveCredential({ vendor, name, kind: 'api_key', apiKey: `${vendor}-${name}` });
  const credential = await store.findCredential(vendor, name);
  if (!credential) throw new Error(`${vendor}/${name} was not stored`);
  return credential.id;
}

const useDefault = (vendor: string, projectKey: string | null, name: string) =>
  store.setDefault({ vendor, projectKey, name, setBy: 'test' });

describe('selectCredential', () => {
  test("the project's default wins over the install's", async () => {
    const client = await stored('anthropic', 'client');
    await stored('anthropic', 'work');
    await useDefault('anthropic', null, 'work');
    await useDefault('anthropic', PROJECT, 'client');
    expect(await selectCredential('anthropic', PROJECT)).toEqual({
      state: 'named',
      vendor: 'anthropic',
      name: 'client',
      scope: 'project',
      id: client,
      kind: 'api_key',
    });
  });

  test("a project default whose credential was removed refuses, and never falls back to the install's", async () => {
    await stored('anthropic', 'client');
    await stored('anthropic', 'work');
    await useDefault('anthropic', null, 'work');
    await useDefault('anthropic', PROJECT, 'client');
    await store.removeCredential('anthropic', 'client');
    const selection = await selectCredential('anthropic', PROJECT);
    expect(selection).toMatchObject({ state: 'refused', vendor: 'anthropic', scope: 'project' });
    expect(selection.state === 'refused' && selection.message).toBe(
      "The project's default anthropic credential 'client' no longer exists. Store it again, or set another with credentialUse (on the CLI: `archon credential use --vendor anthropic --name <name> --project <id|name|key>`)."
    );
  });

  test("without a project default, the install's default is spent, in a project or outside any", async () => {
    const work = await stored('openai', 'work');
    await stored('openai', 'home');
    await useDefault('openai', null, 'work');
    for (const projectKey of [PROJECT, null]) {
      expect(await selectCredential('openai', projectKey)).toEqual({
        state: 'named',
        vendor: 'openai',
        name: 'work',
        scope: 'install',
        id: work,
        kind: 'api_key',
      });
    }
  });

  test('an install default whose credential was removed refuses, even when another is stored', async () => {
    await stored('openai', 'work');
    await stored('openai', 'home');
    await useDefault('openai', null, 'work');
    await store.removeCredential('openai', 'work');
    const selection = await selectCredential('openai', PROJECT);
    expect(selection).toMatchObject({ state: 'refused', scope: 'install' });
    expect(selection.state === 'refused' && selection.message).toContain(
      "The install's default openai credential 'work' no longer exists."
    );
  });

  test('stored credentials with no default refuse, naming the vendor and the command that sets one', async () => {
    await stored('anthropic', 'work');
    const inProject = await selectCredential('anthropic', PROJECT);
    expect(inProject).toEqual({
      state: 'refused',
      vendor: 'anthropic',
      scope: 'install',
      message:
        'No default anthropic credential is set for this project or the install. Set one with credentialUse (on the CLI: `archon credential use --vendor anthropic --name <name>`).',
      fixes: ['archon credential use --vendor anthropic --name <name>'],
    });
    const outside = await selectCredential('anthropic', null);
    expect(outside.state === 'refused' && outside.message).toStartWith(
      'No default anthropic credential is set for the install.'
    );
  });

  test("with nothing stored for the vendor, the provider's own login is used", async () => {
    await stored('openai', 'work');
    await useDefault('openai', null, 'work');
    expect(await selectCredential('anthropic', PROJECT)).toEqual({
      state: 'native',
      vendor: 'anthropic',
    });
  });

  test('a legacy agent id selects by its vendor', async () => {
    const work = await stored('anthropic', 'work');
    await useDefault('anthropic', null, 'work');
    expect(await selectCredential('claude', null)).toMatchObject({
      state: 'named',
      vendor: 'anthropic',
      id: work,
    });
  });
});

test('installCredentialKinds lists the kind each vendor spends outside a project, none for a refusal', async () => {
  await stored('anthropic', 'work');
  await useDefault('anthropic', null, 'work');
  await stored('openai', 'work');
  expect(await installCredentialKinds()).toEqual([{ provider: 'anthropic', kind: 'api_key' }]);
});

describe('projectKeyOfCodebase', () => {
  test("is null without a codebase, and the codebase's project key with one", async () => {
    expect(await projectKeyOfCodebase(null)).toBeNull();
    await db.query(
      "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ('cb-1', 'acme/app', $1)",
      [join(root, 'app')]
    );
    expect(await projectKeyOfCodebase('cb-1')).toBe(
      projectKeyForCodebase(
        { name: 'acme/app', default_cwd: join(root, 'app'), storage_key: null },
        join(root, 'app')
      )
    );
  });

  test('refuses a codebase that does not exist rather than select for the install', async () => {
    await expect(projectKeyOfCodebase('cb-missing')).rejects.toThrow(
      'Codebase cb-missing not found for credential selection.'
    );
  });
});

describe('readCredentialChoices', () => {
  test("reads the choice inside the caller's transaction, per project, by the same rule", async () => {
    await db.query("DELETE FROM remote_agent_codebases WHERE id = 'cb-client'", []);
    await db.query(
      "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ('cb-client', 'client/app', $1)",
      [join(root, 'client')]
    );
    const clientKey = projectKeyForCodebase(
      { name: 'client/app', default_cwd: join(root, 'client'), storage_key: null },
      join(root, 'client')
    );
    // Nothing stored: every project uses the provider's own login.
    const none = await db.withTransaction(query => readCredentialChoices(query));
    expect(none('cb-client', 'anthropic')).toEqual({ kind: 'native' });
    for (const name of ['work', 'personal']) await stored('anthropic', name);
    await useDefault('anthropic', null, 'personal');
    await useDefault('anthropic', clientKey, 'work');
    await useDefault('openai', null, 'gone');
    const choices = await db.withTransaction(query => readCredentialChoices(query));
    expect(choices(null, 'anthropic')).toEqual({ kind: 'named', name: 'personal' });
    expect(choices('cb-client', 'anthropic')).toEqual({ kind: 'named', name: 'work' });
    expect(choices(null, 'openai')).toEqual({ kind: 'refused' });
    // A codebase that is gone spends an unknown credential: it reads as refused, never install.
    expect(choices('cb-missing', 'anthropic')).toEqual({ kind: 'refused' });
  });
});
