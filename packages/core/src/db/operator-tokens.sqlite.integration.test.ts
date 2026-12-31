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
const {
  createOperatorToken,
  listOperatorTokens,
  mintTurnCredential,
  operatorTokenHash,
  operatorTokenName,
  revokeOperatorToken,
  revokeTurnCredential,
  turnCredentialActor,
} = await import('./operator-tokens');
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
      user_id: null,
      expires_at: null,
    },
  ]);
  expect(JSON.stringify(rows.rows)).not.toContain(token);

  expect(await operatorTokenName(operatorTokenHash(token))).toBe('factory-agent');
  expect(await revokeOperatorToken(id)).toBe(true);
  expect(await operatorTokenName(operatorTokenHash(token))).toBeNull();
  expect(await revokeOperatorToken(id)).toBe(false);
});

test('a turn credential names its user until it is revoked or expires, and is never an operator token', async () => {
  const member = await mintTurnCredential('user-1');
  const unidentified = await mintTurnCredential(null);
  expect(await turnCredentialActor(member.token)).toEqual({ kind: 'user', userId: 'user-1' });
  expect(await turnCredentialActor(unidentified.token)).toEqual({ kind: 'unidentified' });

  expect(await listOperatorTokens()).toEqual([]);
  expect(await operatorTokenName(operatorTokenHash(member.token))).toBeNull();
  expect(await revokeOperatorToken(member.id)).toBe(false);

  await revokeTurnCredential(member.id);
  expect(await turnCredentialActor(member.token)).toBeNull();

  await db.query('UPDATE remote_agent_operator_tokens SET expires_at = $1 WHERE id = $2', [
    new Date(Date.now() - 1000).toISOString(),
    unidentified.id,
  ]);
  expect(await turnCredentialActor(unidentified.token)).toBeNull();
  // The next mint deletes the expired row.
  const next = await mintTurnCredential('user-2');
  const rows = await db.query<{ id: string }>('SELECT id FROM remote_agent_operator_tokens', []);
  expect(rows.rows).toEqual([{ id: next.id }]);
});
