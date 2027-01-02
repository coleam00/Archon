import { pool, getDialect } from './connection';
import type { IDatabase } from './adapters/types';
import { toHydratedTimestamp } from './timestamps';
import type { WebPushSubscription, WebPushSubscriptionRow } from '../schemas/web-push';

/** A stored subscription as delivery reads it. Its times are `webPushTakesAsksSince`'s to read. */
export type StoredWebPushSubscription = Omit<WebPushSubscriptionRow, 'created_at' | 'asks_since'>;

export async function listWebPushSubscriptions(
  query: IDatabase['query'] = pool.query
): Promise<StoredWebPushSubscription[]> {
  const result = await query<StoredWebPushSubscription>(
    `SELECT id, user_id, endpoint, p256dh, auth FROM remote_agent_web_push_subscriptions
      ORDER BY created_at, id`
  );
  return [...result.rows];
}

/**
 * From when browsers take the questions finished runs leave: the earliest over the subscriptions,
 * since each message goes to all of them. Null when there are none. An older binary writes
 * no `asks_since`, so its rows count from their creation.
 */
export async function webPushTakesAsksSince(): Promise<Date | null> {
  const { rows } = await pool.query<Pick<WebPushSubscriptionRow, 'created_at' | 'asks_since'>>(
    'SELECT created_at, asks_since FROM remote_agent_web_push_subscriptions'
  );
  // Compared as times: the two columns are not written in one format.
  const times = rows.map(row => toHydratedTimestamp(row.asks_since ?? row.created_at).getTime());
  return times.length === 0 ? null : new Date(Math.min(...times));
}

/** Another user resubmitting a known endpoint leaves the row with its owner, who alone can delete it. */
export async function addWebPushSubscription(
  userId: string,
  subscription: WebPushSubscription,
  query: IDatabase['query'] = pool.query
): Promise<void> {
  await query(
    `INSERT INTO remote_agent_web_push_subscriptions (id, user_id, endpoint, p256dh, auth, asks_since)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth
    WHERE remote_agent_web_push_subscriptions.user_id = excluded.user_id`,
    [
      getDialect().generateUuid(),
      userId,
      subscription.endpoint,
      subscription.keys.p256dh,
      subscription.keys.auth,
      new Date().toISOString(),
    ]
  );
}

export async function deleteWebPushSubscription(endpoint: string, userId?: string): Promise<void> {
  await pool.query(
    `DELETE FROM remote_agent_web_push_subscriptions WHERE endpoint = $1${userId === undefined ? '' : ' AND user_id = $2'}`,
    userId === undefined ? [endpoint] : [endpoint, userId]
  );
}
