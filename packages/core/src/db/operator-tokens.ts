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
 *
 * A chat turn's credential is a row of the same table with `expires_at` set: it names the
 * chatting user (`user_id`, NULL for a sender nobody identified) rather than the operator, so
 * the `archon` calls the turn's assistant makes act as that user (`turnCredentialActor`). It has
 * its own prefix, so the server's bearer dispatch never reads it as an operator token, and the
 * operator-token functions below never list, revoke or accept it. The turn revokes it when it
 * ends; the expiry only covers a process that died before it could.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { ChatActor } from '@archon/chat-contract';
import { pool } from './connection';
import { toHydratedTimestamp, toIsoTimestamp } from './timestamps';

/** How every operator token starts, so a request's `Authorization` header is told apart as ours. */
export const OPERATOR_TOKEN_PREFIX = 'archon_op_';

/** How every chat turn credential starts. An older server looks up only `archon_op_` bearers. */
export const TURN_CREDENTIAL_PREFIX = 'archon_turn_';

/**
 * How long a turn credential lives when its turn never revokes it (the process died). A turn
 * that runs longer has its own later `archon` calls refused, which fails safe.
 */
const TURN_CREDENTIAL_TTL_MS = 24 * 60 * 60 * 1000;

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

/** What is stored of a token, and what a lookup is given in its place. */
export function operatorTokenHash(token: string): string {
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
    [randomUUID(), name, operatorTokenHash(token)]
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('The operator token insert returned no row.');
  return { ...tokenOf(row), token };
}

/** Every live token, oldest first, without the token or its hash. */
export async function listOperatorTokens(): Promise<OperatorToken[]> {
  const result = await pool.query<OperatorTokenRow>(
    'SELECT id, name, created_at FROM remote_agent_operator_tokens WHERE expires_at IS NULL ORDER BY created_at, id'
  );
  return result.rows.map(tokenOf);
}

/** Revoke the token `id`; false when no live token has it. */
export async function revokeOperatorToken(id: string): Promise<boolean> {
  const result = await pool.query(
    'DELETE FROM remote_agent_operator_tokens WHERE id = $1 AND expires_at IS NULL',
    [id]
  );
  return result.rowCount > 0;
}

/** The name the token with this hash stands for, or null when it is unknown or revoked. */
export async function operatorTokenName(tokenHash: string): Promise<string | null> {
  const result = await pool.query<{ name: string }>(
    'SELECT name FROM remote_agent_operator_tokens WHERE token_hash = $1 AND expires_at IS NULL',
    [tokenHash]
  );
  return result.rows[0]?.name ?? null;
}

/**
 * A new credential for one chat turn of `userId` (null: a sender nobody identified), and the id
 * that revokes it. Turn credentials whose expiry has passed are deleted first. `expires_at` is
 * always written here as ISO 8601 UTC, so comparing it with another such string is correct on
 * SQLite's TEXT as on PostgreSQL's timestamp.
 */
export async function mintTurnCredential(
  userId: string | null
): Promise<{ id: string; token: string }> {
  const now = Date.now();
  await pool.query(
    'DELETE FROM remote_agent_operator_tokens WHERE expires_at IS NOT NULL AND expires_at < $1',
    [new Date(now).toISOString()]
  );
  const id = randomUUID();
  const token = `${TURN_CREDENTIAL_PREFIX}${randomBytes(32).toString('base64url')}`;
  await pool.query(
    `INSERT INTO remote_agent_operator_tokens (id, name, token_hash, user_id, expires_at)
     VALUES ($1, 'chat-turn', $2, $3, $4)`,
    [id, operatorTokenHash(token), userId, new Date(now + TURN_CREDENTIAL_TTL_MS).toISOString()]
  );
  return { id, token };
}

/** Who a live turn credential acts as; null when it is unknown, revoked or expired. */
export async function turnCredentialActor(token: string): Promise<ChatActor | null> {
  if (!token.startsWith(TURN_CREDENTIAL_PREFIX)) return null;
  const result = await pool.query<{ user_id: string | null; expires_at: Date | string }>(
    `SELECT user_id, expires_at FROM remote_agent_operator_tokens
     WHERE token_hash = $1 AND expires_at IS NOT NULL`,
    [operatorTokenHash(token)]
  );
  const row = result.rows[0];
  if (row === undefined || toHydratedTimestamp(row.expires_at).getTime() <= Date.now()) return null;
  return row.user_id === null ? { kind: 'unidentified' } : { kind: 'user', userId: row.user_id };
}

/** Revoke the turn credential `id`, when its turn ends. */
export async function revokeTurnCredential(id: string): Promise<void> {
  await pool.query(
    'DELETE FROM remote_agent_operator_tokens WHERE id = $1 AND expires_at IS NOT NULL',
    [id]
  );
}
