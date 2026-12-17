/**
 * The OAuth grants hosted MCP clients hold: the one owner of how a grant is listed and ended.
 *
 * Better Auth's OAuth provider (configured in the server's `auth/instance.ts`) has no grant row.
 * It keys consent, access tokens, refresh tokens and its own family invalidation on the pair of a
 * Better Auth user id and a client id, so here a grant is that pair, with its consent and its live
 * tokens. The tables are shaped by Better Auth, declared in Archon's schema
 * (`migrations/000_combined.sql`) and exist on PostgreSQL only: web login, and with it OAuth,
 * needs PostgreSQL, so an install on SQLite holds no grants.
 *
 * Ending a grant deletes its consent and every token of the pair, so the provider's own validator
 * finds no row on the token's next use; whether a token is active keeps that one owner. Nothing
 * here selects a `token` column, so neither a token nor its hash leaves this module.
 */
import { getDatabase } from './connection';
import { toIsoTimestamp } from './timestamps';

export interface OAuthGrant {
  /** The Better Auth user id of the person who signed in. */
  userId: string;
  userName: string;
  clientId: string;
  clientName: string | null;
  /** Every scope the grant's consent and live tokens hold, sorted. */
  scopes: string[];
  createdAt: string;
  /** When its newest live token was issued, by sign-in or refresh; null with only a consent. */
  lastIssuedAt: string | null;
}

export interface OAuthGrantKey {
  userId: string;
  clientId: string;
}

interface OAuthGrantRow {
  userId: string;
  userName: string;
  clientId: string;
  clientName: string | null;
  scopes: string[];
  createdAt: Date | string;
  lastIssuedAt: Date | string | null;
}

/** The open database when it holds the OAuth tables: PostgreSQL. SQLite has no grants. */
function grantDatabase() {
  const db = getDatabase();
  return db.dialect === 'postgres' ? db : null;
}

/** Every grant with a consent or a live token, oldest first, without any token. */
export async function listOAuthGrants(): Promise<OAuthGrant[]> {
  const db = grantDatabase();
  if (db === null) return [];
  const result = await db.query<OAuthGrantRow>(
    `WITH held AS (
       SELECT "userId", "clientId", scopes, "createdAt", NULL::timestamptz AS issued
         FROM remote_agent_auth_oauth_consent WHERE "userId" IS NOT NULL
       UNION ALL
       SELECT "userId", "clientId", scopes, "createdAt", "createdAt"
         FROM remote_agent_auth_oauth_refresh_token
        WHERE revoked IS NULL AND "expiresAt" > now()
       UNION ALL
       SELECT "userId", "clientId", scopes, "createdAt", "createdAt"
         FROM remote_agent_auth_oauth_access_token
        WHERE "userId" IS NOT NULL AND revoked IS NULL AND "expiresAt" > now()
     )
     SELECT held."userId", u.name AS "userName", held."clientId", c.name AS "clientName",
            COALESCE((SELECT jsonb_agg(DISTINCT s ORDER BY s)
                        FROM held h, jsonb_array_elements_text(h.scopes) AS s
                       WHERE h."userId" = held."userId" AND h."clientId" = held."clientId"),
                     '[]'::jsonb) AS scopes,
            MIN(held."createdAt") AS "createdAt", MAX(held.issued) AS "lastIssuedAt"
       FROM held
       JOIN remote_agent_auth_user u ON u.id = held."userId"
       JOIN remote_agent_auth_oauth_client c ON c."clientId" = held."clientId"
      GROUP BY held."userId", u.name, held."clientId", c.name
      ORDER BY MIN(held."createdAt"), held."clientId", held."userId"`
  );
  return result.rows.map(row => ({
    userId: row.userId,
    userName: row.userName,
    clientId: row.clientId,
    clientName: row.clientName,
    scopes: row.scopes,
    createdAt: toIsoTimestamp(row.createdAt),
    lastIssuedAt: row.lastIssuedAt === null ? null : toIsoTimestamp(row.lastIssuedAt),
  }));
}

/** End the grant of `key`; false when the pair holds no consent and no token. */
export async function revokeOAuthGrant(key: OAuthGrantKey): Promise<boolean> {
  return (await endGrant(key)) > 0;
}

/**
 * End every grant one of whose refresh tokens was revoked other than by rotation; answers how
 * many. The provider sets `rotatedAt` on every rotation and deletes the whole family when an old
 * token is reused, and Archon issues refresh tokens only with `offline_access`, which outlives
 * the web session. So a refresh token revoked without rotation was revoked by its own client at
 * `/oauth2/revoke`, and RFC 7009 §2.1 ends the grant behind it. The provider itself revokes only
 * that token and the access tokens issued from it.
 */
export async function endRevokedOAuthGrants(): Promise<number> {
  const db = grantDatabase();
  if (db === null) return 0;
  const revoked = await db.query<OAuthGrantKey>(
    `SELECT DISTINCT "userId", "clientId" FROM remote_agent_auth_oauth_refresh_token
      WHERE revoked IS NOT NULL AND "rotatedAt" IS NULL`
  );
  for (const key of revoked.rows) await endGrant(key);
  return revoked.rows.length;
}

/**
 * The one definition of ending a grant: the pair's access tokens, refresh tokens and consent go
 * in one transaction. Access tokens go by the pair too, as one issued without a refresh token is
 * not reached by the refresh tokens' cascade. Answers how many rows went.
 */
async function endGrant({ userId, clientId }: OAuthGrantKey): Promise<number> {
  const db = grantDatabase();
  if (db === null) return 0;
  return db.withTransaction(async query => {
    let ended = 0;
    for (const table of [
      'remote_agent_auth_oauth_access_token',
      'remote_agent_auth_oauth_refresh_token',
      'remote_agent_auth_oauth_consent',
    ])
      ended += (
        await query(`DELETE FROM ${table} WHERE "userId" = $1 AND "clientId" = $2`, [
          userId,
          clientId,
        ])
      ).rowCount;
    return ended;
  });
}
