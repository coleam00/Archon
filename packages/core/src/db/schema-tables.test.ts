import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { SqliteAdapter } from './adapters/sqlite';
import { expectedTables, findMissingTables } from './schema-tables';

const roots = trackTempRoots();
let adapter: SqliteAdapter | undefined;

afterEach(async () => {
  await adapter?.close();
  adapter = undefined;
});

describe('findMissingTables on SQLite', () => {
  test('a converged store lacks nothing, and a dropped table is named', async () => {
    const dir = roots(await mkdtemp(join(tmpdir(), 'schema-tables-')));
    adapter = new SqliteAdapter(join(dir, 'archon.db'));
    // Equal, not just covered: the expectation is the convergence itself, so a hand
    // list that drifted from it fails here.
    const catalog = await adapter.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    );
    expect(catalog.rows.map(row => row.name).sort()).toEqual(
      (await expectedTables('sqlite')).sort()
    );
    expect(await findMissingTables(adapter)).toEqual([]);

    // Dropped on the open adapter: reopening the file would re-converge it.
    await adapter.query('DROP TABLE remote_agent_web_push_subscriptions');
    expect(await findMissingTables(adapter)).toEqual(['remote_agent_web_push_subscriptions']);
  });
});

describe('expectedTables', () => {
  test('follows each dialect: the attention sequence is a SQLite table, auth is Postgres-only', async () => {
    const sqlite = await expectedTables('sqlite');
    expect(sqlite).toContain('remote_agent_attention_sequence');
    expect(sqlite.some(table => table.startsWith('remote_agent_auth_'))).toBe(false);

    const postgres = await expectedTables('postgres');
    expect(postgres).toContain('remote_agent_auth_user');
    expect(postgres).toContain('remote_agent_workflow_event_archive');
    expect(postgres).not.toContain('remote_agent_attention_sequence');
    // Dropped by the migration, so never expected.
    expect(postgres).not.toContain('remote_agent_command_templates');
  });
});
