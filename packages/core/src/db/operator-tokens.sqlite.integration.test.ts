// @archon-test-isolated
import { afterAll, expect, mock, test } from 'bun:test';
import { SqliteAdapter, sqliteDialect } from './adapters/sqlite';

const db = new SqliteAdapter(':memory:');
const realConnection = await import('./connection');
mock.module('./connection', () => ({
  ...realConnection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
}));
const { createOperatorToken, operatorTokenName, revokeOperatorToken } = await import(
  './operator-tokens'
);
afterAll(async () => await db.close());

test('a token is stored only as its hash, names its operator, and names nobody once revoked', async () => {
  const { id, token } = await createOperatorToken('factory-agent');
  const rows = await db.query<Record<string, unknown>>(
    'SELECT * FROM remote_agent_operator_tokens',
    []
  );
  expect(rows.rows).toEqual([
    {
      id,
      name: 'factory-agent',
      token_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      created_at: expect.any(String),
    },
  ]);
  expect(JSON.stringify(rows.rows)).not.toContain(token);

  expect(await operatorTokenName(token)).toBe('factory-agent');
  expect(await revokeOperatorToken(id)).toBe(true);
  expect(await operatorTokenName(token)).toBeNull();
  expect(await revokeOperatorToken(id)).toBe(false);
});
