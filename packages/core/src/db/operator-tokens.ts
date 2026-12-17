/**
 * Named operator tokens. A request that sends one (`Authorization: Bearer <token>`) acts as
 * the operator under the token's name, so an operator's agent or connector client can say who
 * it is over HTTP and MCP, as `--as` does on the CLI.
 *
 * Only the hex SHA-256 of a token is stored; the token itself exists once, in `create`'s
 * result. A lookup is one unique-index read of that hash. A token is 256 random bits, so the
 * hash can be neither guessed nor reversed, and the lookup needs no timing-safe compare and no
 * slow password hash. Revoking deletes the row, so the next lookup of the token finds nothing.
 * Nothing here logs a token or its hash.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { pool } from './connection';
import { toIsoTimestamp } from './timestamps';

/** How every operator token starts, so a request's `Authorization` header is told apart as ours. */
export const OPERATOR_TOKEN_PREFIX = 'archon_op_';

export interface OperatorToken {
  id: string;
  name: string;
  createdAt: string;
}

interface OperatorTokenRow {
  id: string;
  name: string;
  created_at: Date | string;
}

function hashOf(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function tokenOf(row: OperatorTokenRow): OperatorToken {
  return { id: row.id, name: row.name, createdAt: toIsoTimestamp(row.created_at) };
}

/** A new token named `name`: the only time the token itself is returned. */
export async function createOperatorToken(
  name: string
): Promise<OperatorToken & { token: string }> {
  const token = `${OPERATOR_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const result = await pool.query<OperatorTokenRow>(
    `INSERT INTO remote_agent_operator_tokens (id, name, token_hash)
     VALUES ($1, $2, $3) RETURNING id, name, created_at`,
    [randomUUID(), name, hashOf(token)]
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('The operator token insert returned no row.');
  return { ...tokenOf(row), token };
}

/** Every live token, oldest first, without the token or its hash. */
export async function listOperatorTokens(): Promise<OperatorToken[]> {
  const result = await pool.query<OperatorTokenRow>(
    'SELECT id, name, created_at FROM remote_agent_operator_tokens ORDER BY created_at, id'
  );
  return result.rows.map(tokenOf);
}

/** Revoke the token `id`; false when no live token has it. */
export async function revokeOperatorToken(id: string): Promise<boolean> {
  const result = await pool.query('DELETE FROM remote_agent_operator_tokens WHERE id = $1', [id]);
  return result.rowCount > 0;
}

/** The name `token` stands for, or null when it is unknown or revoked. */
export async function operatorTokenName(token: string): Promise<string | null> {
  const result = await pool.query<{ name: string }>(
    'SELECT name FROM remote_agent_operator_tokens WHERE token_hash = $1',
    [hashOf(token)]
  );
  return result.rows[0]?.name ?? null;
}
