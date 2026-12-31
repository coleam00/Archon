/**
 * Attention changes as MCP events (`io.modelcontextprotocol/events`, SEP-3415): one event type,
 * `attention.changed`, pushed on a stream the client opens with `events/stream`, or POSTed to a
 * callback it subscribes with `events/subscribe` (`./mcp-webhooks`). The one place that uses the
 * SDK's `EventsExtension`, which it marks experimental. What changed, the cursor and the wait
 * are core's feed (`openAttentionStream`), the one `attention_wait` answers from.
 *
 * One extension serves every request, because a webhook subscription outlives the request that
 * made it. A push stream is still one long request, and in both the client holds the cursor it
 * resumes from.
 */
import {
  EventsError,
  EventsExtension,
  type CheckContext,
  type WebhookSender,
} from '@modelcontextprotocol/server/ext/events';
import {
  feedSelectionSchema,
  openAttentionStream,
  type AttentionStream,
  type AttentionStreamPage,
  type FeedSelection,
} from '@archon/core/operations/attention-feed';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import {
  attentionQueueItemVariants,
  type AttentionQueueItem,
} from '@archon/workflows/attention-queue';
import type { BearerToken } from '@archon/core/db/mcp-event-subscriptions';
import type { ServerExtension } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { bearerIsLive } from '../routes/api-request-auth';
import { getLog } from '../server-log';
import {
  guardSubscribe,
  WEBHOOK_TTL_MS,
  webhookSubscriptionStore,
  type EventsCaller,
  type McpWebhooks,
} from './mcp-webhooks';

export const ATTENTION_EVENT = 'attention.changed';

/**
 * The longest cursor an event carries. The SDK refuses a request over 131,072 characters, so
 * a client given a longer one could not resume; the rest is room for the other fields.
 */
const MAX_CURSOR_LENGTH = 120_000;

const refSchema = z.string().describe('The item, as attention_get takes it');

/** What an event carries: enough to decide whether to read the item, and none of its text. */
const payloadSchema = z.discriminatedUnion('change', [
  z.object({
    change: z.enum(['opened', 'changed']),
    ref: refSchema,
    kind: z.enum(Object.keys(attentionQueueItemVariants) as AttentionQueueItem['kind'][]),
    project: z.string().nullable().describe("The project's key"),
    item: z.string().nullable().describe('The key of the work item it belongs to'),
    priority: z.boolean(),
  }),
  z.object({ change: z.literal('closed'), ref: refSchema }),
]);

function payloadOf(change: AttentionStreamPage['changes'][number]): z.infer<typeof payloadSchema> {
  if (change.change === 'closed') return { change: 'closed', ref: change.entry.ref };
  const { ref, kind, project, item, priority } = change.item;
  return {
    change: change.change,
    ref,
    kind,
    project: project?.key ?? null,
    item: item?.key ?? null,
    priority,
  };
}

/** Why a waiting `check` was woken without a change: its subscription was refreshed. */
const REFRESHED = new Error('The subscription was refreshed.');

/** What `check` keeps for a push stream or webhook subscription between two calls. */
interface OpenSubscription {
  /** Aborts when the subscription ends; the SDK passes the same one on every call. */
  signal: AbortSignal;
  stream: AttentionStream;
  /** The token of the request it was opened in. */
  token: BearerToken;
  /** Aborted when the stored subscription is written, and replaced once `check` has seen it. */
  refreshed: AbortController;
}

/**
 * The events every request's server offers. `caller` is who the request in progress is from.
 * The token of a subscription is looked up again before every delivery, so a token revoked
 * meanwhile gets no more events.
 */
export function mcpEvents(
  deps: Pick<OperatorDeps, 'queue' | 'runTargets'>,
  caller: () => EventsCaller,
  webhooks: McpWebhooks,
  webhookSender: WebhookSender
): ServerExtension {
  const open = new Map<string, OpenSubscription>();
  const store = webhookSubscriptionStore(caller, id => open.get(id)?.refreshed.abort(REFRESHED));
  const events = new EventsExtension({
    // Reads nothing by itself: `check` blocks until attention moves. This is only the shortest
    // gap between two deliveries, and between a failed read and its retry.
    checkIntervalMs: 1000,
    getPrincipal: () => caller().principal,
    // For all clients together; the SDK gives one principal a quarter of it.
    maxSubscriptions: 4096,
    ...(webhooks.kind === 'on' && {
      webhookTtlMs: WEBHOOK_TTL_MS,
      webhookSender,
      webhookStore: store,
    }),
    onerror: err => {
      getLog().warn({ err }, 'mcp.event_failed');
    },
  });
  const extension: ServerExtension = {
    id: events.id,
    setup: ctx => {
      events.setup(ctx);
      guardSubscribe(ctx, webhooks, caller);
    },
  };
  const signal = deps.queue.store.subscribeAttention;
  // A store that cannot tell when attention moves offers no events: reading it on an interval
  // instead would be the polling this replaces.
  if (signal === undefined) return extension;

  const openSubscription = async (
    ctx: CheckContext,
    selection: FeedSelection
  ): Promise<OpenSubscription> => {
    const { token } = caller();
    const opened = await openAttentionStream(deps, signal, selection);
    if (!opened.ok) throw new EventsError('notFound', opened.refusal.message);
    const { stream } = opened;
    const subscription = { signal: ctx.signal, stream, token, refreshed: new AbortController() };
    const end = (): void => {
      if (open.get(ctx.subscriptionId) === subscription) open.delete(ctx.subscriptionId);
      stream.close().catch((err: unknown) => {
        getLog().warn({ err }, 'mcp.event_stream_close_failed');
      });
    };
    if (ctx.signal.aborted) {
      end();
      ctx.signal.throwIfAborted();
    }
    ctx.signal.addEventListener('abort', end, { once: true });
    open.set(ctx.subscriptionId, subscription);
    return subscription;
  };

  /**
   * Whether the subscription may still be told of a change. A webhook subscription's token is
   * the one stored with it, which a refresh replaces. Its first read comes before it is stored,
   * or right after a refresh following a restart, so that one asks for the request's token.
   */
  const mayRead = async (ctx: CheckContext, token: BearerToken, first: boolean) => {
    if (ctx.mode !== 'webhook' || first) return bearerIsLive(token);
    const stored = await store.get(ctx.subscriptionId);
    return stored !== undefined && stored.expiresAt > Date.now();
  };

  events.registerEvent(ATTENTION_EVENT, {
    description:
      'An attention item opened, changed or closed. Read an opened or changed one with attention_get before you act on it. A subscription made without a cursor starts from now: once you have it, call attention_list for what was open already. Made with the cursor attention_list or attention_wait returned, it starts with what changed since.',
    inputSchema: feedSelectionSchema,
    payloadSchema,
    delivery: { poll: false },
    check: async (ctx, selection, cursor) => {
      const held = open.get(ctx.subscriptionId);
      const first = held?.signal !== ctx.signal;
      const subscription = first ? await openSubscription(ctx, selection) : held;
      const { stream, token, refreshed } = subscription;
      // The SDK signs what this call returns with the secret it read before the call, which may
      // have waited for hours. So a refresh ends the wait with nothing new, and the SDK reads the
      // subscription again. Without a cursor there is none to return, and nothing to sign.
      const refreshable = cursor !== null;
      const unchanged = () => {
        subscription.refreshed = new AbortController();
        return { events: [], cursor };
      };
      try {
        const page = await stream
          .next(
            cursor,
            ctx.maxEvents ?? Number.POSITIVE_INFINITY,
            refreshable ? AbortSignal.any([ctx.signal, refreshed.signal]) : ctx.signal
          )
          .catch((err: unknown) => {
            if (err === REFRESHED) return undefined;
            throw err;
          });
        if (page === undefined) return unchanged();
        if (page.cursor.length > MAX_CURSOR_LENGTH)
          throw new EventsError(
            'unsupported',
            'Too many items are open for an event subscription to resume from. Narrow it by project or label, or use attention_wait.'
          );
        if (!(await mayRead(ctx, token, first)))
          throw new EventsError(
            'forbidden',
            'The token of this subscription is expired or revoked. Connect again with a working one.'
          );
        if (refreshable && refreshed.signal.aborted) {
          stream.retry();
          return unchanged();
        }
        const timestamp = new Date().toISOString();
        return {
          events: page.changes.map(change => ({
            eventId: change.id,
            timestamp,
            data: payloadOf(change),
          })),
          cursor: page.cursor,
          hasMore: page.hasMore,
          truncated: page.truncated,
        };
      } catch (err) {
        stream.retry();
        // The SDK tells a push client and nobody else.
        if (!(err instanceof EventsError) && !ctx.signal.aborted)
          getLog().warn({ err }, 'mcp.event_read_failed');
        throw err;
      }
    },
  });
  return extension;
}
