/**
 * MCP clients' webhook subscriptions to events (`remote_agent_mcp_event_subscriptions`): where
 * each wants its POSTs, the secret that signs them, and the kind and hash of the token that made
 * or last refreshed it. The MCP SDK's Events engine decides what a subscription means; the server
 * hands it these rows (`server/src/mcp/mcp-webhooks.ts`). This module is the only code that
 * reads, writes or deletes them, and the only one that encrypts and decrypts their secrets, with
 * the key every stored credential uses. Nothing here logs a URL, a secret or a hash.
 */
import { createLogger } from '@archon/paths/logger';
import { decryptToken, encryptToken, getEncryptionKey } from '../utils/token-crypto';
import { pool } from './connection';
import { toHydratedTimestamp } from './timestamps';

/** A bearer token as Archon remembers it: which store holds it, and the hash found there. */
export interface BearerToken {
  kind: 'operator' | 'oauth';
  hash: string;
}

/** One subscription. Times are epoch milliseconds. */
export interface McpEventSubscription {
  id: string;
  principal: string;
  name: string;
  arguments: Record<string, unknown>;
  url: string;
  secret: string;
  /** The secret a rotation replaced, which signs beside the new one until it ends. */
  previousSecret?: { secret: string; expiresAt: number };
  token: BearerToken;
  expiresAt: number;
  createdAt: number;
}

interface McpEventSubscriptionRow {
  id: string;
  principal: string;
  event_name: string;
  arguments: string;
  callback_url: string;
  secret_encrypted: string;
  previous_secret_encrypted: string | null;
  previous_secret_expires_at: Date | string | null;
  token_kind: BearerToken['kind'];
  token_hash: string;
  expires_at: Date | string;
  created_at: Date | string;
}

const COLUMNS =
  'id, principal, event_name, arguments, callback_url, secret_encrypted, previous_secret_encrypted, previous_secret_expires_at, token_kind, token_hash, expires_at, created_at';

/**
 * How long an ended row may stay. The SDK deletes a row when its subscription ends and wants an
 * expired one kept for a while; a row it never saw end (the server was down) goes after this.
 */
const ENDED_ROW_KEPT_MS = 60 * 60 * 1000;

/** Created on first use, so a test's logger mock is in place. */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  cachedLog ??= createLogger('db.mcp_event_subscriptions');
  return cachedLog;
}

const millis = (value: Date | string): number => toHydratedTimestamp(value).getTime();

/** The secrets of a row, or undefined when this install's key is not the one that encrypted them. */
function secretsOf(
  row: McpEventSubscriptionRow
): Pick<McpEventSubscription, 'secret' | 'previousSecret'> | undefined {
  // Outside the catch: a malformed key is the operator's to fix, not an unreadable row.
  const key = getEncryptionKey();
  try {
    return {
      secret: decryptToken(row.secret_encrypted, key),
      ...(row.previous_secret_encrypted !== null &&
        row.previous_secret_expires_at !== null && {
          previousSecret: {
            secret: decryptToken(row.previous_secret_encrypted, key),
            expiresAt: millis(row.previous_secret_expires_at),
          },
        }),
    };
  } catch (err) {
    getLog().warn(
      {
        err,
        subscriptionId: row.id,
        hint: 'A stored webhook subscription could not be read with the current credential key. It counts as ended; its client can subscribe again.',
      },
      'db.mcp_event_subscription_unreadable'
    );
    return undefined;
  }
}

/**
 * A row as its subscription. One whose secrets cannot be read counts as gone: nothing can be
 * signed for it, and the client's next subscribe verifies its callback again and overwrites the
 * row. Throwing instead would refuse that subscribe too, for good.
 */
function subscriptionOf(row: McpEventSubscriptionRow): McpEventSubscription | undefined {
  const secrets = secretsOf(row);
  if (secrets === undefined) return undefined;
  return {
    id: row.id,
    principal: row.principal,
    name: row.event_name,
    arguments: JSON.parse(row.arguments) as Record<string, unknown>,
    url: row.callback_url,
    ...secrets,
    token: { kind: row.token_kind, hash: row.token_hash },
    expiresAt: millis(row.expires_at),
    createdAt: millis(row.created_at),
  };
}

export async function getMcpEventSubscription(
  id: string
): Promise<McpEventSubscription | undefined> {
  const result = await pool.query<McpEventSubscriptionRow>(
    `SELECT ${COLUMNS} FROM remote_agent_mcp_event_subscriptions WHERE id = $1`,
    [id]
  );
  const row = result.rows[0];
  return row && subscriptionOf(row);
}

export async function listMcpEventSubscriptions(name: string): Promise<McpEventSubscription[]> {
  const result = await pool.query<McpEventSubscriptionRow>(
    `SELECT ${COLUMNS} FROM remote_agent_mcp_event_subscriptions WHERE event_name = $1 ORDER BY id`,
    [name]
  );
  return result.rows.map(subscriptionOf).filter(subscription => subscription !== undefined);
}

/** Store `subscription`, in place of the row with its id, and delete rows that ended long ago. */
export async function putMcpEventSubscription(subscription: McpEventSubscription): Promise<void> {
  const key = getEncryptionKey();
  const { previousSecret, token } = subscription;
  // ISO 8601 in both databases, so SQLite compares these as text in the order of time.
  const iso = (ms: number): string => new Date(ms).toISOString();
  await pool.query('DELETE FROM remote_agent_mcp_event_subscriptions WHERE expires_at < $1', [
    iso(Date.now() - ENDED_ROW_KEPT_MS),
  ]);
  await pool.query(
    `INSERT INTO remote_agent_mcp_event_subscriptions (${COLUMNS})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (id) DO UPDATE SET
       principal = excluded.principal,
       event_name = excluded.event_name,
       arguments = excluded.arguments,
       callback_url = excluded.callback_url,
       secret_encrypted = excluded.secret_encrypted,
       previous_secret_encrypted = excluded.previous_secret_encrypted,
       previous_secret_expires_at = excluded.previous_secret_expires_at,
       token_kind = excluded.token_kind,
       token_hash = excluded.token_hash,
       expires_at = excluded.expires_at,
       created_at = excluded.created_at`,
    [
      subscription.id,
      subscription.principal,
      subscription.name,
      JSON.stringify(subscription.arguments),
      subscription.url,
      encryptToken(subscription.secret, key),
      previousSecret ? encryptToken(previousSecret.secret, key) : null,
      previousSecret ? iso(previousSecret.expiresAt) : null,
      token.kind,
      token.hash,
      iso(subscription.expiresAt),
      iso(subscription.createdAt),
    ]
  );
}

/** Whether a row was deleted. */
export async function deleteMcpEventSubscription(id: string): Promise<boolean> {
  const result = await pool.query(
    'DELETE FROM remote_agent_mcp_event_subscriptions WHERE id = $1',
    [id]
  );
  return result.rowCount > 0;
}
