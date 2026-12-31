/**
 * Webhook delivery of MCP events (`events/subscribe`): whether this install offers it, how long
 * a subscription lasts, and where the SDK's Events engine keeps its subscriptions. The engine
 * verifies callbacks, signs, delivers and retries; `./mcp-events` says what an event is.
 */
import {
  deleteMcpEventSubscription,
  getMcpEventSubscription,
  listMcpEventSubscriptions,
  putMcpEventSubscription,
  type BearerToken,
} from '@archon/core/db/mcp-event-subscriptions';
import { publicUrl } from '@archon/paths/public-url';
import type { ServerExtensionContext } from '@modelcontextprotocol/server';
import {
  EVENTS_SUBSCRIBE_METHOD,
  EVENTS_UNSUBSCRIBE_METHOD,
  EventsError,
  type WebhookSubscriptionStore,
} from '@modelcontextprotocol/server/ext/events';
import { bearerIsLive } from '../routes/api-request-auth';

/** Who a request to `/mcp` is from, as the events it asks for need to know it. */
export interface EventsCaller {
  token: BearerToken;
  /** Whose subscriptions the request may refresh or end: the same for a renewed OAuth token. */
  principal: string;
  /** When the token ends, in epoch milliseconds; undefined for one that does not. */
  tokenExpiresAt?: number;
}

/**
 * The longest a subscription lasts without a refresh. After a restart nothing is delivered until
 * the client refreshes, so this is also about how late a restart can make an event.
 */
export const WEBHOOK_TTL_MS = 10 * 60 * 1000;

export type McpWebhooksOffReason =
  | 'not_turned_on'
  | 'bad_value'
  | 'no_public_url'
  | 'public_url_not_https';
export type McpWebhooks = { kind: 'on' } | { kind: 'off'; reason: McpWebhooksOffReason };

/** What an operator does to turn webhook delivery on, per reason it is off. */
export const MCP_WEBHOOKS_OFF_HINTS: Record<McpWebhooksOffReason, string> = {
  not_turned_on:
    'Webhook delivery of MCP events is off. The operator turns it on with ARCHON_MCP_WEBHOOKS=true and an https ARCHON_PUBLIC_URL; until then use attention_wait.',
  bad_value:
    'Webhook delivery of MCP events is off: ARCHON_MCP_WEBHOOKS is neither true nor false. The operator sets it to true; until then use attention_wait.',
  no_public_url:
    'Webhook delivery of MCP events is off: it needs ARCHON_PUBLIC_URL, an https URL, which the operator has not set; until then use attention_wait.',
  public_url_not_https:
    'Webhook delivery of MCP events is off: it needs an https ARCHON_PUBLIC_URL, and the one set is http; until then use attention_wait.',
};

/** Throws what `publicUrl` throws; boot has already refused such a value. */
export function resolveMcpWebhooks(env: NodeJS.ProcessEnv = process.env): McpWebhooks {
  const value = env.ARCHON_MCP_WEBHOOKS?.trim();
  if (!value || value === 'false') return { kind: 'off', reason: 'not_turned_on' };
  if (value !== 'true') return { kind: 'off', reason: 'bad_value' };
  const url = publicUrl(env);
  if (!url) return { kind: 'off', reason: 'no_public_url' };
  if (!url.origin.startsWith('https://')) return { kind: 'off', reason: 'public_url_not_https' };
  return { kind: 'on' };
}

/**
 * The SDK's subscription store over the database. A subscription lives only as long as the token
 * that made or last refreshed it, so `get`, which the SDK asks before every check, retry and
 * refresh, answers one whose token is dead as expired. The SDK then deletes the row and stops
 * delivering; answering that there is none would leave both. When the token cannot be looked up
 * `get` throws, and the SDK tries again later.
 *
 * `caller` is the request in progress, whose token `put` keeps beside the record. `onPut` is
 * told of every record stored.
 */
export function webhookSubscriptionStore(
  caller: () => EventsCaller,
  onPut: (id: string) => void
): WebhookSubscriptionStore {
  return {
    get: async id => {
      const stored = await getMcpEventSubscription(id);
      if (stored === undefined || (await bearerIsLive(stored.token))) return stored;
      return { ...stored, expiresAt: 0 };
    },
    put: async record => {
      await putMcpEventSubscription({ ...record, token: caller().token });
      onPut(record.id);
    },
    delete: deleteMcpEventSubscription,
    listByName: async function* (name) {
      yield* await listMcpEventSubscriptions(name);
    },
  };
}

/**
 * What Archon adds in front of the SDK's `events/subscribe`: while delivery is off, the refusal
 * that says how to turn it on; while it is on, a lifetime that ends no later than the caller's
 * token, so a client told to refresh in time is not left waiting on a subscription that ended
 * with its token. The SDK caps the lifetime at `WEBHOOK_TTL_MS` and grants at least a minute.
 */
export function guardSubscribe(
  ctx: ServerExtensionContext,
  webhooks: McpWebhooks,
  caller: () => EventsCaller
): void {
  if (webhooks.kind === 'off') {
    const { reason } = webhooks;
    for (const method of [EVENTS_SUBSCRIBE_METHOD, EVENTS_UNSUBSCRIBE_METHOD])
      ctx.use(method, () => {
        throw new EventsError('unsupported', MCP_WEBHOOKS_OFF_HINTS[reason]);
      });
    return;
  }
  ctx.use(EVENTS_SUBSCRIBE_METHOD, (request, requestCtx, next) => {
    const { tokenExpiresAt } = caller();
    if (tokenExpiresAt === undefined) return next(request, requestCtx);
    const left = Math.max(1, tokenExpiresAt - Date.now());
    const asked = request.params?.ttlMs ?? WEBHOOK_TTL_MS;
    // Not a number: left as sent, for the SDK to refuse.
    const ttlMs = typeof asked === 'number' ? Math.min(asked, left) : asked;
    return next({ ...request, params: { ...request.params, ttlMs } }, requestCtx);
  });
}
