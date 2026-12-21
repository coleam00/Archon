/**
 * The one-time adoption of per-user AI credentials as named install credentials, on a
 * SQLite file an older build left behind and the adapter then opens.
 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { getSchemaSQL } from './bundled-schema';
import { ADOPT_USER_PROVIDER_KEYS_SQL } from './credential-adoption';
import { SqliteAdapter } from './adapters/sqlite';
import { prepareAll } from './adapters/sqlite-statements';

const trackTempRoot = trackTempRoots();

test('PostgreSQL runs the same adoption SQL as SQLite: the bundled schema contains it verbatim', () => {
  // A Windows checkout gives the .sql file CRLF line endings (`* text=auto`); the constant has LF.
  expect(getSchemaSQL().replaceAll('\r\n', '\n')).toContain(ADOPT_USER_PROVIDER_KEYS_SQL);
});

interface SourceRow {
  id: string;
  user: string;
  provider: string;
  kind: 'api_key' | 'oauth';
  cipher: string;
}

/** A database with the current schema, holding `users` and their per-user `rows`. */
async function olderInstall(
  users: { id: string; displayName: string | null }[],
  rows: SourceRow[]
): Promise<string> {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-credential-adoption-')));
  const path = join(root, 'archon.db');
  await new SqliteAdapter(path).close();
  withRaw(path, raw => {
    for (const user of users) {
      raw.run('INSERT INTO remote_agent_users (id, display_name) VALUES (?, ?)', [
        user.id,
        user.displayName,
      ]);
    }
    for (const row of rows) {
      raw.run(
        `INSERT INTO remote_agent_user_provider_keys
           (id, user_id, provider, kind, api_key_encrypted, oauth_creds_encrypted)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          row.id,
          row.user,
          row.provider,
          row.kind,
          row.kind === 'api_key' ? row.cipher : null,
          row.kind === 'oauth' ? row.cipher : null,
        ]
      );
    }
  });
  return path;
}

function withRaw<T>(path: string, use: (raw: Database) => T): T {
  const raw = new Database(path);
  try {
    return use(raw);
  } finally {
    raw.close();
  }
}

/** Opens the database as a newer build does, which runs the pending data migration. */
async function open(path: string): Promise<void> {
  await new SqliteAdapter(path).close();
}

function credentials(path: string): unknown[] {
  return withRaw(path, raw =>
    prepareAll(
      raw,
      `SELECT id, vendor, name, kind, api_key_encrypted, oauth_creds_encrypted
       FROM remote_agent_credentials ORDER BY vendor, name`
    )
  );
}

function defaults(path: string): unknown[] {
  return withRaw(path, raw =>
    prepareAll(
      raw,
      `SELECT vendor, project_key, credential_name, set_by
       FROM remote_agent_credential_defaults ORDER BY vendor`
    )
  );
}

describe('credential adoption', () => {
  test("a vendor one user stored becomes a credential named after them and the install's default", async () => {
    const path = await olderInstall(
      [{ id: 'u-ada', displayName: '  Ada Lovelace ' }],
      [{ id: 'k-1', user: 'u-ada', provider: 'anthropic', kind: 'oauth', cipher: 'iv:tag:ant' }]
    );
    await open(path);
    expect(credentials(path)).toEqual([
      {
        id: 'k-1',
        vendor: 'anthropic',
        name: 'ada-lovelace',
        kind: 'oauth',
        api_key_encrypted: null,
        // The ciphertext is copied as is: the same encryption key reads it.
        oauth_creds_encrypted: 'iv:tag:ant',
      },
    ]);
    expect(defaults(path)).toEqual([
      {
        vendor: 'anthropic',
        project_key: null,
        credential_name: 'ada-lovelace',
        set_by: 'adoption',
      },
    ]);
  });

  test('a vendor two users stored becomes two credentials, one per user, with no default', async () => {
    const path = await olderInstall(
      [
        { id: 'u-ada', displayName: 'Ada' },
        { id: 'u-bob', displayName: 'Bob' },
      ],
      [
        { id: 'k-ada', user: 'u-ada', provider: 'openai', kind: 'api_key', cipher: 'c-ada' },
        { id: 'k-bob', user: 'u-bob', provider: 'openai', kind: 'api_key', cipher: 'c-bob' },
      ]
    );
    await open(path);
    expect(credentials(path)).toEqual([
      expect.objectContaining({ id: 'k-ada', name: 'ada', api_key_encrypted: 'c-ada' }),
      expect.objectContaining({ id: 'k-bob', name: 'bob', api_key_encrypted: 'c-bob' }),
    ]);
    // Runs refuse until the operator picks one, rather than spend one user's account.
    expect(defaults(path)).toEqual([]);
  });

  test('a user with no display name, or one another user of the vendor shares, is named by id', async () => {
    const path = await olderInstall(
      [
        { id: 'u-anon', displayName: null },
        { id: 'u-sam-1', displayName: 'Sam' },
        { id: 'u-sam-2', displayName: 'sam' },
      ],
      [
        { id: 'k-anon', user: 'u-anon', provider: 'anthropic', kind: 'api_key', cipher: 'c' },
        { id: 'k-sam-1', user: 'u-sam-1', provider: 'openai', kind: 'api_key', cipher: 'c1' },
        { id: 'k-sam-2', user: 'u-sam-2', provider: 'openai', kind: 'api_key', cipher: 'c2' },
      ]
    );
    await open(path);
    expect(credentials(path)).toEqual([
      expect.objectContaining({ vendor: 'anthropic', name: 'u-anon' }),
      expect.objectContaining({ vendor: 'openai', name: 'u-sam-1' }),
      expect.objectContaining({ vendor: 'openai', name: 'u-sam-2' }),
    ]);
  });

  test('an install default the operator already set is kept', async () => {
    const path = await olderInstall(
      [{ id: 'u-ada', displayName: 'Ada' }],
      [{ id: 'k-1', user: 'u-ada', provider: 'anthropic', kind: 'api_key', cipher: 'c' }]
    );
    withRaw(path, raw =>
      raw.run(
        `INSERT INTO remote_agent_credential_defaults (vendor, project_key, credential_name, set_by)
         VALUES ('anthropic', NULL, 'work', 'operator')`
      )
    );
    await open(path);
    expect(defaults(path)).toEqual([
      { vendor: 'anthropic', project_key: null, credential_name: 'work', set_by: 'operator' },
    ]);
  });

  test('a removed adopted credential does not come back on the next open', async () => {
    const path = await olderInstall(
      [{ id: 'u-ada', displayName: 'Ada' }],
      [{ id: 'k-1', user: 'u-ada', provider: 'anthropic', kind: 'api_key', cipher: 'c' }]
    );
    await open(path);
    withRaw(path, raw => {
      raw.run("DELETE FROM remote_agent_credentials WHERE name = 'ada'");
      raw.run('DELETE FROM remote_agent_credential_defaults');
    });
    await open(path);
    expect(credentials(path)).toEqual([]);
    expect(defaults(path)).toEqual([]);
    // The source table is only read: older binaries may still use it.
    expect(
      withRaw(path, raw => prepareAll(raw, 'SELECT id FROM remote_agent_user_provider_keys'))
    ).toEqual([{ id: 'k-1' }]);
  });
});
