/**
 * The run limit's (`concurrency.runs`) part in admitting queued starts. A host's queued starts
 * are decided by one walk (`decideHostStarts`); the drain admits from it, a new start of the
 * host is ordered behind it, and the report of starts waiting for the limit reads it. So a
 * start is reported waiting for the limit only when the next drain holds it for that.
 * Without a limit, nothing here reads another resource or takes `lockAdmission`.
 */
import { decideHostStarts, drainableStarts } from '@archon/workflows/host-start-decision';
import type { HostStartVerdict } from '@archon/workflows/host-start-decision';
import type { QueuedStart, ResourceSlotOccupancy } from '@archon/workflows/resource-start-store';
import type { RunLimit } from '@archon/workflows/schemas/run-limit';
import {
  lockResourceSlotForAdmission,
  readResourceSlotForAdmission,
  readRunLimit,
  resourceStartOccupancy,
  type TransactionQuery,
} from './resource-slots';
import { PRIORITY_ITEMS_CTE, queueOrderSql } from './item-priorities';

/**
 * The decision for every queued start of `hostId`, in its queue order (`queueOrderSql`), with
 * `room` for the run limit. Locks each resource the host queues on and reads it; `known` is a
 * resource the caller already locked and read. `readOnly` reads each resource without locking
 * it or releasing its dead holders, for a report that must not take SQLite's writer lock.
 */
export async function readHostDecision(
  query: TransactionQuery,
  hostId: string,
  room: number,
  known?: { resource: string; slot: ResourceSlotOccupancy },
  readOnly = false
): Promise<HostStartVerdict[]> {
  const queued = await query<{ id: string; resource_key: string }>(
    `WITH RECURSIVE ${PRIORITY_ITEMS_CTE}
     SELECT r.id, r.resource_key FROM remote_agent_resource_start_requests r
      WHERE r.host_id = $1 AND r.status = 'queued' ORDER BY ${queueOrderSql('r')}`,
    [hostId]
  );
  const slots = new Map<string, ResourceSlotOccupancy>();
  if (known) slots.set(known.resource, known.slot);
  for (const { resource_key: resource } of queued.rows) {
    if (slots.has(resource)) continue;
    const { capacity } = readOnly
      ? await readResourceSlotForAdmission(query, resource)
      : await lockResourceSlotForAdmission(query, resource);
    slots.set(resource, await resourceStartOccupancy(query, resource, capacity, { readOnly }));
  }
  const order = queued.rows.map(row => String(row.id));
  return decideHostStarts({ hostId, slots, order, room });
}

/**
 * The queued starts a drain of `hostId` on `resource` admits now, in order, from `slot` read
 * under the resource's lock. Without a limit, all its drainable starts (`drainableStarts`).
 * With one, the host's decision admits only up to the host's next start admitted on another
 * resource: a host drain that passes over its resources until a pass admits nothing
 * (`drainResourceStartHost`) therefore admits in the host's queue order, and each resource's
 * drain stays its own transaction, which reads room taken between two of them.
 */
export async function drainAdmits(
  query: TransactionQuery,
  hostId: string,
  resource: string,
  slot: ResourceSlotOccupancy
): Promise<QueuedStart[]> {
  const runLimit = await readRunLimit(query);
  if (!runLimit) return drainableStarts(slot, hostId);
  const room = Math.max(0, runLimit.limit - runLimit.live);
  const admits: QueuedStart[] = [];
  for (const verdict of await readHostDecision(query, hostId, room, { resource, slot })) {
    if (verdict.verdict !== 'admit') continue;
    if (verdict.resource !== resource) break;
    admits.push(verdict.start);
  }
  return admits;
}

/**
 * The run limit with the queued requests that only it holds now: those each host's decision
 * holds for the limit's room (`decideHostStarts`), each host read as its next drain reads it.
 * Null when no limit is set. `readOnly` reads without writing (see `readHostDecision`).
 */
export async function readRunLimitWaiting(
  query: TransactionQuery,
  { readOnly = false }: { readOnly?: boolean } = {}
): Promise<(RunLimit & { waiting: string[] }) | null> {
  const runLimit = await readRunLimit(query);
  if (!runLimit) return null;
  const room = Math.max(0, runLimit.limit - runLimit.live);
  const hosts = await query<{ host_id: string }>(
    `SELECT DISTINCT host_id FROM remote_agent_resource_start_requests
      WHERE status = 'queued' ORDER BY host_id`
  );
  const waiting: string[] = [];
  for (const { host_id: hostId } of hosts.rows)
    for (const verdict of await readHostDecision(query, hostId, room, undefined, readOnly))
      if (verdict.verdict === 'held' && verdict.by === 'run-limit') waiting.push(verdict.start.id);
  return { limit: runLimit.limit, live: runLimit.live, waiting };
}
