/**
 * The run limit's (`concurrency.runs`) part in admitting queued starts. A host's queued starts
 * are decided by one walk (`decideHostStarts`); the drain admits from it, a new start of the
 * host is ordered behind it, and the report of starts waiting for the limit reads it from a
 * read-only snapshot. So a start is reported waiting for the limit when the next drain would
 * hold it for that as of the snapshot; an admission committing meanwhile can make it stale.
 * Without a limit, a drain here decides one resource alone (`drainDecision`), reads no other
 * resource and takes no `lockAdmission`; the other reports then read that same decision.
 */
import {
  admittedStarts,
  decideHostStarts,
  drainableStarts,
  drainDecision,
  itemsLimitedStarts,
  runHeldStarts,
  usageLimitedStarts,
} from '@archon/workflows/host-start-decision';
import type { HostQueueDrain, HostStartVerdict } from '@archon/workflows/host-start-decision';
import type {
  ItemsLimitedStart,
  QueuedStart,
  ResourceSlotOccupancy,
  RunHeldStart,
  UsageLimitedStart,
} from '@archon/workflows/resource-start-store';
import type { CountedRunLimit, RunLimit } from '@archon/workflows/schemas/run-limit';
import {
  lockResourceSlotForAdmission,
  readResourceSlotForAdmission,
  readRunLimit,
  resourceStartOccupancy,
  type AdmissionFacts,
  type TransactionQuery,
} from './resource-slots';
import { queueRankCtes, queueOrderSql } from './item-priorities';
import { toIsoTimestamp } from './timestamps';
import { sqlInList } from './sql-in-list';

/**
 * The decision for every queued start of `hostId`, in its queue order (`queueOrderSql`),
 * under `runLimit`. Locks each resource the host queues on and reads it beside the
 * transaction's `facts`; `known` is a resource the caller already locked and read. `readOnly`
 * reads each resource without locking it or releasing its dead holders, for a report read in a
 * read-only transaction. `only` leaves out every request it does not name (`HostQueueDrain`).
 */
export async function readHostDecision(
  query: TransactionQuery,
  facts: AdmissionFacts,
  hostId: string,
  runLimit: CountedRunLimit,
  {
    known,
    readOnly = false,
    only,
  }: {
    known?: { resource: string; slot: ResourceSlotOccupancy };
    readOnly?: boolean;
    only?: HostQueueDrain['only'];
  } = {}
): Promise<HostStartVerdict[]> {
  const queued = await query<{ id: string; resource_key: string }>(
    `WITH RECURSIVE ${queueRankCtes()}
     SELECT r.id, r.resource_key FROM remote_agent_resource_start_requests r
      WHERE r.host_id = $1 AND r.status = 'queued' ORDER BY ${queueOrderSql('r')}`,
    [hostId]
  );
  const slots = new Map<string, ResourceSlotOccupancy>();
  if (known) slots.set(known.resource, known.slot);
  for (const { resource_key: resource } of queued.rows)
    if (!slots.has(resource)) slots.set(resource, await readSlot(query, facts, resource, readOnly));
  const order = queued.rows.map(row => String(row.id)).filter(id => only?.has(id) ?? true);
  return decideHostStarts({ hostId, slots, order, runLimit });
}

/**
 * One resource's occupancy as admission reads it: locked, or with `readOnly` read without a
 * lock or releasing dead holders (see `readHostDecision`).
 */
async function readSlot(
  query: TransactionQuery,
  facts: AdmissionFacts,
  resource: string,
  readOnly: boolean
): Promise<ResourceSlotOccupancy> {
  const { capacity } = readOnly
    ? await readResourceSlotForAdmission(query, facts.config, resource)
    : await lockResourceSlotForAdmission(query, facts.config, resource);
  return resourceStartOccupancy(query, facts, resource, capacity, { readOnly });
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
  facts: AdmissionFacts,
  { hostId, resource, only }: HostQueueDrain,
  slot: ResourceSlotOccupancy
): Promise<QueuedStart[]> {
  const runLimit = await readRunLimit(query, facts.config);
  if (!runLimit) return drainableStarts(slot, hostId, only);
  const admits: QueuedStart[] = [];
  const known = { resource, slot };
  for (const verdict of await readHostDecision(query, facts, hostId, runLimit, { known, only })) {
    if (verdict.verdict !== 'admit') continue;
    if (verdict.resource !== resource) break;
    admits.push(verdict.start);
  }
  return admits;
}

/**
 * The run limit with the queued requests that only it holds now: those each host's decision
 * holds for the limit (`decideHostStarts`), each host read as its next drain reads it.
 * Null when no limit is set. `readOnly` reads without writing (see `readHostDecision`).
 */
export async function readRunLimitWaiting(
  query: TransactionQuery,
  facts: AdmissionFacts,
  { readOnly = false }: { readOnly?: boolean } = {}
): Promise<(RunLimit & { waiting: string[] }) | null> {
  const runLimit = await readRunLimit(query, facts.config);
  if (!runLimit) return null;
  const waiting = runHeldStarts(await queuedVerdicts(query, facts, runLimit, readOnly)).flatMap(
    held => (held.holds === 'run-limit' ? [held.requestId] : [])
  );
  return { limit: runLimit.limit, live: runLimit.trees.length, waiting };
}

/**
 * What the next drain of each queued start decides (`drainAdmits`): with no run limit each
 * resource's own decision (`drainDecision`), with one each host's across its resources. A start
 * a hold keeps is out of its slot's queue (`resourceStartOccupancy`), so it has no verdict.
 */
async function nextDrainVerdicts(
  query: TransactionQuery,
  facts: AdmissionFacts,
  readOnly: boolean
): Promise<HostStartVerdict[]> {
  const runLimit = await readRunLimit(query, facts.config);
  return runLimit
    ? queuedVerdicts(query, facts, runLimit, readOnly)
    : resourceDrainVerdicts(query, facts, readOnly);
}

/** The ids of the queued starts their next drain admits now (`nextDrainVerdicts`). */
export async function readDrainableStarts(
  query: TransactionQuery,
  facts: AdmissionFacts,
  { readOnly = false }: { readOnly?: boolean } = {}
): Promise<string[]> {
  return admittedStarts(await nextDrainVerdicts(query, facts, readOnly)).map(start => start.id);
}

/** The queued starts that wait for runs now (`runHeldStarts`), as their next drain decides them. */
export async function readRunHeldStarts(
  query: TransactionQuery,
  facts: AdmissionFacts,
  { readOnly = false }: { readOnly?: boolean } = {}
): Promise<RunHeldStart[]> {
  return runHeldStarts(await nextDrainVerdicts(query, facts, readOnly));
}

/**
 * The queued starts the items limit of their resource holds now (`itemsLimitedStarts`), as their
 * next drain decides them.
 */
export async function readItemsLimitedStarts(
  query: TransactionQuery,
  facts: AdmissionFacts,
  { readOnly = false }: { readOnly?: boolean } = {}
): Promise<ItemsLimitedStart[]> {
  return itemsLimitedStarts(await nextDrainVerdicts(query, facts, readOnly));
}

/**
 * The queued starts a provider's usage limit holds now (`usageLimitedStarts`), as their next
 * drain decides them (`nextDrainVerdicts`).
 */
export async function readUsageLimitedStarts(
  query: TransactionQuery,
  facts: AdmissionFacts,
  { readOnly = false }: { readOnly?: boolean } = {}
): Promise<UsageLimitedStart[]> {
  const held = usageLimitedStarts(await nextDrainVerdicts(query, facts, readOnly));
  if (held.length === 0) return [];
  const params: unknown[] = [];
  const ids = sqlInList(
    params,
    held.map(start => start.requestId)
  );
  const queued = await query<{ id: string; created_at: string | Date }>(
    `SELECT id, created_at FROM remote_agent_resource_start_requests WHERE id IN (${ids})`,
    params
  );
  const queuedAt = new Map(
    queued.rows.map(row => [String(row.id), toIsoTimestamp(row.created_at)])
  );
  return held.map(start => ({ ...start, queuedAt: queuedAt.get(start.requestId) ?? null }));
}

/** What each resource's drain by each host decides with no run limit (`drainDecision`). */
async function resourceDrainVerdicts(
  query: TransactionQuery,
  facts: AdmissionFacts,
  readOnly: boolean
): Promise<HostStartVerdict[]> {
  const queued = await query<{ resource_key: string; host_id: string }>(
    `SELECT DISTINCT resource_key, host_id FROM remote_agent_resource_start_requests
      WHERE status = 'queued' ORDER BY resource_key, host_id`
  );
  const slots = new Map<string, ResourceSlotOccupancy>();
  const verdicts: HostStartVerdict[] = [];
  for (const { resource_key: resource, host_id: hostId } of queued.rows) {
    const slot = slots.get(resource) ?? (await readSlot(query, facts, resource, readOnly));
    slots.set(resource, slot);
    verdicts.push(...drainDecision(slot, hostId, resource));
  }
  return verdicts;
}

/** Every host's decision for its queued starts (`readHostDecision`), hosts in id order. */
async function queuedVerdicts(
  query: TransactionQuery,
  facts: AdmissionFacts,
  runLimit: CountedRunLimit,
  readOnly: boolean
): Promise<HostStartVerdict[]> {
  const hosts = await query<{ host_id: string }>(
    `SELECT DISTINCT host_id FROM remote_agent_resource_start_requests
      WHERE status = 'queued' ORDER BY host_id`
  );
  const verdicts: HostStartVerdict[] = [];
  for (const { host_id: hostId } of hosts.rows)
    verdicts.push(...(await readHostDecision(query, facts, hostId, runLimit, { readOnly })));
  return verdicts;
}
