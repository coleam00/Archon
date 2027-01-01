/**
 * Queued requests on hosts outside a given set: what waits for a drain the reading install
 * does not run. Only a drain of a request's own host admits it (`queueOrderSql` per host), so
 * such a request moves only when that host drains.
 */
import type { OffHostQueuedStart } from '@archon/workflows/resource-start-store';
import { getDatabase } from './connection';
import { PRIORITY_ITEMS_CTE, queueOrderSql } from './item-priorities';
import { sqlInList } from './sql-in-list';
import { toIsoTimestamp } from './timestamps';

/** See `IResourceStartStore.listQueuedStartsOffHosts`. */
export async function listQueuedStartsOffHosts(
  hostIds: readonly string[],
  itemId?: string
): Promise<OffHostQueuedStart[]> {
  const params: unknown[] = [];
  const offHosts =
    hostIds.length === 0 ? '' : `AND r.host_id NOT IN (${sqlInList(params, hostIds)})`;
  const onItem = itemId === undefined ? '' : `AND r.item_id = $${String(params.push(itemId))}`;
  const result = await getDatabase().query<{
    id: string;
    resource_key: string;
    host_id: string;
    item_id: string | null;
    blocker_run_id: string | null;
    created_at: string | Date;
  }>(
    `WITH RECURSIVE ${PRIORITY_ITEMS_CTE}
     SELECT r.id, r.resource_key, r.host_id, r.item_id, r.created_at,
            CASE WHEN r.blocker_kind = 'run' THEN r.blocker_run_id END AS blocker_run_id
       FROM remote_agent_resource_start_requests r
      WHERE r.status = 'queued' ${offHosts} ${onItem}
      ORDER BY ${queueOrderSql('r')}`,
    params
  );
  return result.rows.map(row => ({
    requestId: String(row.id),
    resource: row.resource_key,
    hostId: row.host_id,
    itemId: row.item_id === null ? null : String(row.item_id),
    queuedAt: toIsoTimestamp(row.created_at),
    blockerRunId: row.blocker_run_id === null ? null : String(row.blocker_run_id),
  }));
}
