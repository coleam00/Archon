/**
 * Attention changes as MCP events (`io.modelcontextprotocol/events`, SEP-3415): one event type,
 * `attention.changed`, pushed on a stream the client opens with `events/stream`. The one place
 * that uses the SDK's Events API, which it marks experimental. What changed, the cursor and the
 * wait are core's feed (`openAttentionStream`), the one `attention_wait` answers from.
 *
 * Everything here lives for one request: the stream is that request, and the client holds the
 * cursor it resumes from.
 */
import { EventsError, EventsExtension } from '@modelcontextprotocol/server/ext/events';
import {
  feedSelectionSchema,
  openAttentionStream,
  type AttentionStream,
  type AttentionStreamPage,
} from '@archon/core/operations/attention-feed';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import {
  attentionQueueItemVariants,
  type AttentionQueueItem,
} from '@archon/workflows/attention-queue';
import { z } from 'zod';
import type { BearerLookup } from '../routes/api-request-auth';
import { getLog } from '../server-log';

export const ATTENTION_EVENT = 'attention.changed';

/**
 * The longest cursor a stream hands out. The SDK refuses a request over 131,072 characters, so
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

/** Throws unless the token that opened the stream may still read: ends it, or has it retried. */
async function assertMayRead(bearerNow: () => Promise<BearerLookup>): Promise<void> {
  const bearer = await bearerNow();
  switch (bearer.kind) {
    case 'operator':
    case 'oauth':
      return;
    case 'none':
    case 'refused':
      throw new EventsError(
        'forbidden',
        'The token this stream was opened with is expired or revoked. Connect again with a working one.'
      );
    case 'failed':
      throw new Error('Could not verify the token of this stream; trying again.', {
        cause: bearer.error,
      });
  }
}

/**
 * The events one request's server offers. `bearerNow` looks the request's token up again; it is
 * asked before every delivery, so a token revoked while its stream is open gets no more events.
 */
export function mcpEvents(
  deps: Pick<OperatorDeps, 'queue' | 'runTargets'>,
  bearerNow: () => Promise<BearerLookup>
): EventsExtension {
  const events = new EventsExtension({
    // Reads nothing by itself: `check` blocks until attention moves. This is only the shortest
    // gap between two deliveries, and between a failed read and its retry.
    checkIntervalMs: 1000,
    onerror: err => {
      getLog().warn({ err }, 'mcp.event_failed');
    },
  });
  const signal = deps.queue.store.subscribeAttention;
  // A store that cannot tell when attention moves offers no events: reading it on an interval
  // instead would be the polling this replaces.
  if (signal === undefined) return events;

  // One request opens one stream at most.
  let stream: AttentionStream | undefined;
  events.registerEvent(ATTENTION_EVENT, {
    description:
      'An attention item opened, changed or closed. Read an opened or changed one with attention_get before you act on it. A stream opened without a cursor starts from now: once it is open, call attention_list for what was open already. Opened with the cursor attention_list or attention_wait returned, it starts with what changed since.',
    inputSchema: feedSelectionSchema,
    payloadSchema,
    delivery: { poll: false },
    onSubscribe: async (_ctx, selection) => {
      const opened = await openAttentionStream(deps, signal, selection);
      if (!opened.ok) throw new EventsError('notFound', opened.refusal.message);
      stream = opened.stream;
    },
    onUnsubscribe: async () => {
      await stream?.close();
    },
    check: async (ctx, _selection, cursor) => {
      if (stream === undefined) throw new Error('An event stream was read before it was opened.');
      try {
        const page = await stream.next(
          cursor,
          ctx.maxEvents ?? Number.POSITIVE_INFINITY,
          ctx.signal
        );
        if (page.cursor.length > MAX_CURSOR_LENGTH)
          throw new EventsError(
            'unsupported',
            'Too many items are open for an event stream to resume from. Narrow the stream by project or label, or use attention_wait.'
          );
        const timestamp = new Date().toISOString();
        const result = {
          events: page.changes.map(change => ({
            eventId: change.id,
            timestamp,
            data: payloadOf(change),
          })),
          cursor: page.cursor,
          hasMore: page.hasMore,
          truncated: page.truncated,
        };
        await assertMayRead(bearerNow);
        return result;
      } catch (err) {
        stream.retry();
        // The SDK tells the client and nobody else.
        if (!(err instanceof EventsError) && !ctx.signal.aborted)
          getLog().warn({ err }, 'mcp.event_read_failed');
        throw err;
      }
    },
  });
  return events;
}
