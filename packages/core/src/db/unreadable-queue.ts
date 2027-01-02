/**
 * Queued requests whose stored launch does not read. Admission keeps queue order
 * (`queueOrderSql`), so each holds every request behind it on its resource and host until
 * it is withdrawn.
 */
import type { UnreadableQueuedStart } from '@archon/workflows/resource-start-store';
import type { PreparedWorkflowLaunch } from '@archon/workflows/schemas/resource-start';
import { preparedWorkflowLaunchSchema } from '@archon/workflows/schemas/resource-start';
import { getDatabase } from './connection';
import { toIsoTimestamp } from './timestamps';
import { queueRankCtes, queuedAheadSql, queuePlacesCte, type QueuePlace } from './item-priorities';

/** A stored launch, or null when it does not read: a request can be withdrawn either way. */
export function readableLaunch(stored: unknown): PreparedWorkflowLaunch | null {
  try {
    const parsed = preparedWorkflowLaunchSchema.safeParse(
      typeof stored === 'string' ? JSON.parse(stored) : stored
    );
    return parsed.success ? parsed.data : null;
  } catch {
    // Malformed JSON reads as no launch, the same as one that fails its schema.
    return null;
  }
}

/** See `IResourceStartStore.listUnreadableQueuedStarts`. */
export async function listUnreadableQueuedStarts(
  itemId?: string
): Promise<UnreadableQueuedStart[]> {
  return (await unreadableQueued(itemId)).map(
    ({ rank: _rank, position: _position, ...start }) => start
  );
}

/**
 * The queued requests whose launch does not read, each with its place in queue order; with
 * `itemId`, those on that item. `behind` counts the whole queue either way.
 */
export async function unreadableQueued(
  itemId?: string
): Promise<(UnreadableQueuedStart & QueuePlace)[]> {
  const result = await getDatabase().query<{
    id: string;
    resource_key: string;
    host_id: string;
    item_id: string | null;
    launch: unknown;
    created_at: string | Date;
    queue_position: number | string;
    queue_rank: number | string;
    behind: number | string;
  }>(
    `WITH RECURSIVE ${queueRankCtes()}, ${queuePlacesCte()}
     SELECT r.id, r.resource_key, r.host_id, r.item_id, r.launch, r.created_at, r.queue_position,
            own.queue_rank,
            (SELECT COUNT(*) FROM queue_places q WHERE ${queuedAheadSql('own', 'q')}) AS behind
       FROM queue_places own JOIN remote_agent_resource_start_requests r ON r.id = own.id
      ${itemId === undefined ? '' : 'WHERE r.item_id = $1'}
      ORDER BY own.queue_rank, own.queue_position`,
    itemId === undefined ? [] : [itemId]
  );
  return result.rows
    .filter(row => readableLaunch(row.launch) === null)
    .map(row => ({
      requestId: String(row.id),
      resource: row.resource_key,
      hostId: row.host_id,
      itemId: row.item_id === null ? null : String(row.item_id),
      queuedAt: toIsoTimestamp(row.created_at),
      // Postgres returns COUNT(*) and BIGSERIAL as strings.
      behind: Number(row.behind),
      rank: Number(row.queue_rank),
      position: Number(row.queue_position),
    }));
}
