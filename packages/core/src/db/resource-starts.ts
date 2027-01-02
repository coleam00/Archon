import { storedBindingRefusal } from '@archon/workflows/schemas/binding-refusal';
import { skippedFireNotice } from '@archon/workflows/skipped-fire-notice';
import { WORKFLOW_NOTICE_LIMITS } from '@archon/workflows/workflow-notice';
import { insertWorkflowEvent } from './workflow-events';
import { z } from 'zod';
import {
  DIRECT_START_HOST_ID,
  admissionCapacity,
  compareCodeUnits,
  preparedBindingStart,
} from '@archon/workflows/resource-start-store';
import { queueRankAt, type ResourceSlotInspection } from '@archon/workflows/schemas/resource-slot';
import { ENGINE_RESOURCE_PREFIXES } from '@archon/workflows/schemas/resource-name';
import { loadAdmissionConfig, type AdmissionConfig } from '../config/concurrency-config';
import { sqlInList } from './sql-in-list';
import type { HostQueueDrain } from '@archon/workflows/host-start-decision';
import {
  decideBindingStart,
  decideStart,
  heldRequestStatus,
  storedBlocker,
} from '@archon/workflows/start-admission';
import type {
  HeldPreparation,
  IResourceStartStore,
  PreparedBindingInput,
  RefusedPreparation,
  StartBlocker,
  ResourceStartRequestInspection,
  ReturnedQueuedStart,
  QueuedResourceStartInspection,
  SkippedItemStart,
} from '@archon/workflows/resource-start-store';
export { SourceReceiptDigestConflictError } from '@archon/workflows/resource-start-store';
export type {
  StartBindingInspection,
  StartReceiptInspection,
  ResourceStartRequestInspection,
} from '@archon/workflows/resource-start-store';
import type {
  PreparedWorkflowLaunch,
  QueuedItemStart,
  ResourceStartBindingIntent,
  ResourceStartDisposition,
  ResourceStartIntent,
} from '@archon/workflows/schemas/resource-start';
import {
  CLAIMABLE_START_BINDING_STATUSES,
  sourceReceiptInputSchema,
  preparedWorkflowLaunchSchema,
  readResourceStartOrigin,
} from '@archon/workflows/schemas/resource-start';
import { countStartLimits, type StartLimitColumns } from './start-limits';
export { readItemStartLimits } from './start-limits';
import { workflowRunStatusSchema } from '@archon/workflows/schemas/workflow-run';
import { getDatabase, getDialect } from './connection';
import { nameTransaction } from './adapters/transaction-notes';
import {
  addResourceSlotHolder,
  configuredAdmissionCapacity,
  handStartCapacity,
  liveResourceSlotHolders,
  lockAdmission,
  lockResourceSlot,
  lockResourceSlotForAdmission,
  readAdmissionFacts,
  readQueuedRows,
  resourceStartOccupancy,
  parseQueuedResourceStart,
  type TransactionQuery as Query,
} from './resource-slots';
import { readLiveAdmissionRuns, resourceWaiters } from './live-admission-runs';
import { checkoutSharers } from './checkout-claim';
import { type HoldCover, readHoldCover, readHoldsNow } from './holds';
import { readItemsInWork } from './items-in-work';
import { drainAdmits } from './run-room';
import { newStartRunLimitFact, runLimitFact } from './start-facts';
import { PromisedCheckoutError } from '@archon/isolation/types';
import { promisedBranch } from './promised-checkout';
import {
  isQueuedAhead,
  queueRankCtes,
  queuedAheadSql,
  queueOrderSql,
  queueRankSql,
  readStartRank,
} from './item-priorities';
import { insertWorkflowRun } from './workflows';
import { ensureItem } from './items';
import { launchRunsStep } from './item-step';
import { recordRefusalFacts } from './refused-starts';
import { currentProcessOwner } from '@archon/paths/process-owner';
import { readableLaunch, unreadableQueued } from './unreadable-queue';
import { heldIntent } from './install-hold';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { insertStartReceipt, storableIntent } from './start-receipt-writes';
import { parseStoredJson, storedWorkflowName } from './stored-intent';
import { disposition, readStoredIntent, type RequestRow } from './start-receipt-reads';
export {
  findStart,
  getStartReceipt,
  listPendingStartBindings,
  listStartReceipts,
} from './start-receipt-reads';
export { openRestarts } from './run-repairs';
export { listUnreadableQueuedStarts } from './unreadable-queue';
export { listQueuedStartsOffHosts } from './undrained-queue';
export { recordHostDrain, listFailedHostDrains } from './host-drains';
import { WorkflowStatusReadError } from './workflow-run-reads';
import { toIsoTimestamp } from './timestamps';
import { ItemsLimitError, StartHeldError, RunLimitError } from '@archon/workflows/store';

/** Start requests are the run holder's durable FIFO waiters for a resource slot. */
async function admitExisting(
  query: Query,
  resource: string,
  start: { id: string; launch: PreparedWorkflowLaunch }
): Promise<ResourceStartDisposition> {
  // Preparation resolved the start's item onto its request; the run takes it from there.
  const request = await query<{ item_id: string | null }>(
    'SELECT item_id FROM remote_agent_resource_start_requests WHERE id = $1',
    [start.id]
  );
  await insertWorkflowRun(query, start.launch.run, {
    itemId: request.rows[0]?.item_id ?? null,
  });
  await query(
    `UPDATE remote_agent_resource_start_requests
        SET status = 'admitted', admitted_at = ${getDialect().now()}, blocker_run_id = NULL
      WHERE id = $1 AND status = 'queued'`,
    [start.id]
  );
  await addResourceSlotHolder(query, resource, { kind: 'run', id: start.id });
  return { status: 'admitted', requestId: start.id, runId: start.id };
}

/** Admit or queue a new start. `config` is read before the transaction's admission lock. */
async function admitResourceStartWithQuery(
  query: Query,
  config: AdmissionConfig,
  intent: ResourceStartIntent,
  itemId: string | null = null,
  limits: StartLimitColumns = { startLimit: null, grantsLimit: null }
): Promise<ResourceStartDisposition> {
  await lockAdmission(query);
  const recorded = await lockResourceSlot(query, intent.resource, intent.capacity);
  const existing = await query<RequestRow>(
    'SELECT * FROM remote_agent_resource_start_requests WHERE id = $1',
    [intent.launch.run.id]
  );
  if (existing.rows[0]) return disposition(existing.rows[0]);

  const launch = preparedWorkflowLaunchSchema.parse(intent.launch);
  const facts = await readAdmissionFacts(query, config);
  const capacity = configuredAdmissionCapacity(facts.config, intent.resource, recorded.capacity);
  const slot = await resourceStartOccupancy(query, facts, intent.resource, capacity);
  // The binding's caller checked the hold. `decideBindingStart` says how `overlap` acts.
  // The run limit's `ahead` reads the host's queue on every resource, so a burst of starts onto a
  // busy resource pays for it only when nothing else holds the start.
  const rank = await readStartRank(query, itemId, intent.resource);
  const resource = { slot, launch, hostId: intent.hostId, itemId, rank };
  const held = await decideBindingStart(resource, intent.overlap, () =>
    newStartRunLimitFact(query, facts, intent, slot)
  );
  const blocker = storedBlocker(held);
  const status = held && blocker ? heldRequestStatus(held, intent.overlap) : 'queued';
  await query(
    `INSERT INTO remote_agent_resource_start_requests
       (id, resource_key, host_id, overlap_policy, status, blocker_run_id, blocker_kind, launch, receipt_id, binding_id, item_id, start_limit, grants_limit)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      intent.launch.run.id,
      intent.resource,
      intent.hostId,
      intent.overlap,
      status,
      blocker?.id ?? null,
      blocker?.kind ?? null,
      JSON.stringify(intent.launch),
      intent.receipt?.receiptId ?? null,
      intent.receipt?.bindingId ?? null,
      itemId,
      limits.startLimit,
      limits.grantsLimit,
    ]
  );
  const row: RequestRow = {
    id: intent.launch.run.id,
    resource_key: intent.resource,
    host_id: intent.hostId,
    overlap_policy: intent.overlap,
    status,
    blocker_run_id: blocker?.id ?? null,
    blocker_kind: blocker?.kind ?? null,
    launch: intent.launch,
  };
  const result = blocker
    ? disposition(row)
    : await admitExisting(query, intent.resource, { id: row.id, launch });
  await recordSkippedFireNotice(query, intent, result);
  return result;
}

async function recordSkippedFireNotice(
  query: Query,
  intent: ResourceStartIntent,
  result: ResourceStartDisposition
): Promise<void> {
  if (result.status !== 'skipped' || !intent.receipt) return;
  const receipt = (
    await query<{ delivery_id: string | null; source_actor: unknown }>(
      'SELECT delivery_id, source_actor FROM remote_agent_start_receipts WHERE id = $1',
      [intent.receipt.receiptId]
    )
  ).rows[0];
  if (!receipt) throw new Error('Resource start receipt missing');
  const notice = skippedFireNotice(
    {
      deliveryId: receipt.delivery_id,
      sourceActor: sourceReceiptInputSchema.shape.sourceActor.parse(
        parseStoredJson(receipt.source_actor)
      ),
    },
    { ...intent, bindingId: intent.receipt.bindingId },
    result
  );
  if (notice) {
    const count = await query<{ count: string | number }>(
      "SELECT COUNT(*) AS count FROM remote_agent_workflow_events WHERE workflow_run_id = $1 AND event_type = 'workflow_notice'",
      [notice.runId]
    );
    if (Number(count.rows[0]?.count ?? 0) >= WORKFLOW_NOTICE_LIMITS.perRun) return;
    await insertWorkflowEvent(query, {
      workflow_run_id: notice.runId,
      event_type: 'workflow_notice',
      data: notice.data,
    });
  }
}

export async function admitResourceStart(
  intent: ResourceStartIntent
): Promise<ResourceStartDisposition> {
  const config = await loadAdmissionConfig();
  return getDatabase().withTransaction(query => {
    nameTransaction(query, 'admission.start');
    return admitResourceStartWithQuery(query, config, intent);
  });
}

export async function admitPendingRun(input: {
  resource: string;
  capacity?: number;
  launch: PreparedWorkflowLaunch;
}): Promise<StartBlocker | null> {
  const launch = preparedWorkflowLaunchSchema.parse(input.launch);
  const id = launch.run.id;
  const config = await loadAdmissionConfig();
  return getDatabase().withTransaction(async query => {
    nameTransaction(query, 'admission.hand_start');
    await lockAdmission(query);
    const recorded = await lockResourceSlot(query, input.resource);
    const existing = await query<RequestRow>(
      'SELECT * FROM remote_agent_resource_start_requests WHERE id = $1',
      [id]
    );
    const request = existing.rows[0];
    if (request?.status === 'admitted') return null;
    if (request) throw new Error(`Run '${id}' already has a ${request.status} resource request`);
    const run = await query<{
      status: string;
      item_id: string | null;
      parent_run_id: string | null;
      codebase_id: string | null;
    }>(
      'SELECT status, item_id, parent_run_id, codebase_id FROM remote_agent_workflow_runs WHERE id = $1',
      [id]
    );
    const status = run.rows[0]?.status;
    // Checked before the hold, so a start cancelled while it waits for the withdrawal stops waiting.
    if (status !== 'pending') throw new Error(`Run '${id}' is ${status ?? 'missing'}, not pending`);
    const topLevel = run.rows[0]?.parent_run_id == null;
    const itemId = run.rows[0]?.item_id == null ? null : String(run.rows[0].item_id);
    const sharers = topLevel ? undefined : await checkoutSharers(query, id, launch.execution.cwd);
    const facts = await readAdmissionFacts(query, config);
    const capacity = handStartCapacity(facts.config, input, recorded.capacity);
    const held = decideStart({
      // A child belongs to a parent that already runs: no hold keeps it out of a slot, as the
      // claim lets it through (`decideClaim`).
      holds: topLevel
        ? await facts.holds.keeping({
            codebaseId: run.rows[0]?.codebase_id ?? null,
            itemId,
          })
        : [],
      resource: {
        slot: await resourceStartOccupancy(query, facts, input.resource, capacity, { sharers }),
        launch,
        hostId: DIRECT_START_HOST_ID,
        itemId,
        rank: await readStartRank(query, itemId, input.resource),
      },
      // A sub-run of a counted tree passes.
      runLimit: await runLimitFact(query, facts.config, id),
    });
    // Holds and the limits are thrown: the caller waits for them, not for a resource.
    if (held?.holds === 'hold') throw new StartHeldError(held.by);
    if (held?.holds === 'run-limit') throw new RunLimitError(held.runLimit);
    if (held?.holds === 'items-limit') throw new ItemsLimitError(held.itemsLimit, input.resource);
    // Only preparation records a start's providers, so a hand start is never held for one.
    if (held?.holds === 'usage-limit')
      throw new Error(`Hand start '${id}' records providers, which only a binding start does`);
    if (held) return held;
    await query(
      `INSERT INTO remote_agent_resource_start_requests
         (id, resource_key, host_id, overlap_policy, status, launch, admitted_at)
         VALUES ($1, $2, $3, 'queue', 'admitted', $4, ${getDialect().now()})`,
      [id, input.resource, DIRECT_START_HOST_ID, JSON.stringify(launch)]
    );
    await addResourceSlotHolder(query, input.resource, { kind: 'run', id });
    return null;
  });
}

/**
 * Admit this host's queued requests that fit the slot, its items limit and the run limit; none a
 * hold keeps (`resourceStartOccupancy` leaves those out of the queue). One whose named branch was
 * promised to another start while it waited goes back to preparation, whose own admission refuses
 * it on its receipt (`promisedBranch`).
 */
export async function drainResourceStarts(
  options: HostQueueDrain
): Promise<(ResourceStartDisposition | ReturnedQueuedStart)[]> {
  const config = await loadAdmissionConfig();
  return getDatabase().withTransaction(async query => {
    nameTransaction(query, 'admission.drain');
    await lockAdmission(query);
    const facts = await readAdmissionFacts(query, config);
    const { capacity } = await lockResourceSlotForAdmission(query, facts.config, options.resource);
    const slot = await resourceStartOccupancy(query, facts, options.resource, capacity);
    const decided: (ResourceStartDisposition | ReturnedQueuedStart)[] = [];
    for (const start of await drainAdmits(query, facts, options, slot)) {
      if (await promisedBranch(query, start.launch)) {
        const origin = readResourceStartOrigin(start.launch.run.metadata);
        const launch =
          origin && (await returnToPreparation(query, { requestId: start.id, ...origin }));
        if (launch) decided.push({ status: 'returned', requestId: start.id, launch });
        continue;
      }
      decided.push(await admitExisting(query, options.resource, start));
    }
    return decided;
  });
}

export async function hasStartReceiptForDelivery(
  sourceInstanceId: string,
  deliveryId: string
): Promise<boolean> {
  const found = await getDatabase().query(
    'SELECT 1 FROM remote_agent_start_receipts WHERE source_instance_id = $1 AND delivery_id = $2',
    [sourceInstanceId, deliveryId]
  );
  return found.rows.length > 0;
}

function inspectJoinedRunStatus(runId: string, storedStatus: string | null) {
  if (storedStatus === null) return null;
  const status = workflowRunStatusSchema.safeParse(storedStatus);
  if (!status.success) {
    throw new WorkflowStatusReadError(runId, storedStatus);
  }
  return status.data;
}

interface RequestInspectionRow extends Record<string, unknown> {
  run_status: string | null;
  blocker_run_status: string | null;
}

function inspectRequest(row: RequestInspectionRow): ResourceStartRequestInspection {
  return {
    id: String(row.id),
    resource: String(row.resource_key),
    hostId: String(row.host_id),
    overlap: row.overlap_policy as ResourceStartRequestInspection['overlap'],
    status: row.status as ResourceStartRequestInspection['status'],
    runStatus: inspectJoinedRunStatus(String(row.id), row.run_status),
    blocker:
      (row.blocker_kind === 'run' || row.blocker_kind === 'request') &&
      typeof row.blocker_run_id === 'string'
        ? { kind: row.blocker_kind, id: row.blocker_run_id }
        : null,
    blockerRunStatus: inspectJoinedRunStatus(String(row.blocker_run_id), row.blocker_run_status),
    launch: preparedWorkflowLaunchSchema.parse(parseStoredJson(row.launch)),
  };
}

const requestInspectionSelect = `SELECT r.*, own.status AS run_status, w.status AS blocker_run_status
  FROM remote_agent_resource_start_requests r
  LEFT JOIN remote_agent_workflow_runs own ON own.id = r.id
  LEFT JOIN remote_agent_workflow_runs w
    ON r.blocker_kind = 'run' AND w.id = r.blocker_run_id`;

export async function getResourceStartRequest(
  id: string
): Promise<ResourceStartRequestInspection | null> {
  const result = await getDatabase().query<RequestInspectionRow>(
    `${requestInspectionSelect} WHERE r.id = $1`,
    [id]
  );
  return result.rows[0] ? inspectRequest(result.rows[0]) : null;
}

export const skippedItemStartsSql = `SELECT id, resource_key, blocker_kind, blocker_run_id, launch
       FROM remote_agent_resource_start_requests
      WHERE item_id = $1 AND status = 'skipped'
      ORDER BY queue_position`;

export async function listSkippedItemStarts(itemId: string): Promise<SkippedItemStart[]> {
  const result = await getDatabase().query<{
    id: string;
    resource_key: string;
    blocker_kind: string | null;
    blocker_run_id: string | null;
    launch: unknown;
  }>(skippedItemStartsSql, [itemId]);
  return result.rows.map(row => ({
    requestId: row.id,
    workflow: storedWorkflowName(row.launch),
    resource: row.resource_key,
    blockerRunId: row.blocker_kind === 'run' ? row.blocker_run_id : null,
  }));
}

export async function listQueuedResourceStartsForHost(
  hostId: string
): Promise<QueuedResourceStartInspection[]> {
  const result = await getDatabase().query<RequestInspectionRow>(
    `WITH RECURSIVE ${queueRankCtes()}
     ${requestInspectionSelect}
      WHERE r.host_id = $1 AND r.status = 'queued'
      ORDER BY r.resource_key, ${queueOrderSql('r')}`,
    [hostId]
  );
  return result.rows.map(row => {
    try {
      parseQueuedResourceStart(row);
      return inspectRequest(row);
    } catch (error) {
      return {
        id: String(row.id),
        resource: String(row.resource_key),
        receiptId: typeof row.receipt_id === 'string' ? row.receipt_id : undefined,
        error,
      };
    }
  });
}

/**
 * Every resource slot, or the named ones that exist, as admission reads them
 * (`IResourceStartStore.listResourceSlots`): its limit, its live run holders, the paused runs
 * waiting for a slot (`resourceWaiters`), the queued starts a drain considers, in drain order, and
 * the items in work (`readItemsInWork`). A start a hold keeps is left out, as it is of the drain
 * (`resourceStartOccupancy`). Read in one read transaction (`readHoldsNow`), so it takes no writer
 * lock and releases nothing; a holder whose run ended is skipped, not removed.
 */
export async function listResourceSlots({
  resources,
}: {
  resources?: readonly string[];
} = {}): Promise<ResourceSlotInspection[]> {
  if (resources?.length === 0) return [];
  const config = await loadAdmissionConfig();
  const installed = config.resourceCapacities();
  return readHoldsNow(async query => {
    const params: unknown[] = ENGINE_RESOURCE_PREFIXES.map(prefix => `${prefix}%`);
    const engine = params.map((_, i) => `resource_key NOT LIKE $${String(i + 1)}`).join(' AND ');
    const named =
      resources === undefined ? '' : ` AND resource_key IN (${sqlInList(params, resources)})`;
    const slots = await query<{ resource_key: string; capacity: number | string }>(
      `SELECT resource_key, capacity FROM remote_agent_resource_slots WHERE ${engine}${named}`,
      params
    );
    const holds = await readHoldCover(query);
    const live = await readLiveAdmissionRuns(query);
    // A live holder is a live run or one a run hold keeps, and `live` lists both.
    const names = new Map(live.map(run => [run.id, run.workflow_name]));
    const inspected: ResourceSlotInspection[] = [];
    for (const slot of [...slots.rows].sort((a, b) =>
      compareCodeUnits(a.resource_key, b.resource_key)
    )) {
      const resource = slot.resource_key;
      const holderIds = (await liveResourceSlotHolders(query, resource, { readOnly: true }))
        .filter(holder => holder.kind === 'run')
        .map(holder => holder.id);
      const queue: ResourceSlotInspection['queued'] = [];
      for (const row of await readQueuedRows(query, resource, { readOnly: true })) {
        if (await keptByHold(holds, row, resource)) continue;
        queue.push({
          requestId: String(row.id),
          hostId: String(row.host_id),
          workflowName: storedWorkflowName(row.launch),
          rank: queueRankAt(Number(row.queue_rank)),
        });
      }
      inspected.push({
        resource,
        ...admissionCapacity(installed.get(resource), Number(slot.capacity)),
        holders: holderIds.map(runId => ({ runId, workflowName: names.get(runId) ?? null })),
        waiters: resourceWaiters(live, resource, new Set(holderIds)).map(({ id, since }) => ({
          runId: id,
          workflowName: names.get(id) ?? null,
          since,
        })),
        queued: queue,
        items: await readItemsInWork(query, { config, holds, live }, resource),
      });
    }
    return inspected;
  });
}

/**
 * Whether a hold keeps a queued start out of the drain. A row that does not parse is not
 * kept: the drain stops at it (`queueError`), so it stays listed where it blocks.
 */
async function keptByHold(cover: HoldCover, row: unknown, resource: string): Promise<boolean> {
  let start: ReturnType<typeof parseQueuedResourceStart>;
  try {
    start = parseQueuedResourceStart(row, resource);
  } catch (error) {
    if (!(error instanceof z.ZodError || error instanceof SyntaxError)) throw error;
    return false;
  }
  const holds = await cover.keeping({
    codebaseId: start.launch.run.codebase_id,
    itemId: start.itemId,
  });
  return holds.length > 0;
}

/** The read behind `listQueuedItemStarts`, named so a test can explain it. */
export const queuedItemStartsSql = (): string => `WITH RECURSIVE ${queueRankCtes()}
     SELECT r.id, r.resource_key, r.host_id, r.launch, r.created_at, r.queue_position,
       ${queueRankSql('r')} AS queue_rank,
       (SELECT COUNT(*) FROM remote_agent_resource_start_requests q
         WHERE q.resource_key = r.resource_key AND q.host_id = r.host_id
           AND q.status = 'queued' AND ${queuedAheadSql('q', 'r')}) AS ahead
       FROM remote_agent_resource_start_requests r
      WHERE r.item_id = $1 AND r.status = 'queued'
      ORDER BY ${queueOrderSql('r')}`;
export async function listQueuedItemStarts(itemId: string): Promise<QueuedItemStart[]> {
  const result = await getDatabase().query<{
    id: string;
    resource_key: string;
    host_id: string;
    launch: unknown;
    created_at: string | Date;
    queue_position: number | string;
    queue_rank: number | string;
    ahead: number | string;
  }>(queuedItemStartsSql(), [itemId]);
  const unreadable = result.rows.length === 0 ? [] : await unreadableQueued();
  return result.rows.map(row => ({
    requestId: row.id,
    workflow: storedWorkflowName(row.launch),
    role: launchRunsStep(row.launch),
    resource: row.resource_key,
    hostId: row.host_id,
    queuedAt: toIsoTimestamp(row.created_at),
    // Postgres returns COUNT(*) as a string.
    ahead: Number(row.ahead),
    blockedBy:
      unreadable.find(
        head =>
          head.resource === row.resource_key &&
          head.hostId === row.host_id &&
          isQueuedAhead(head, {
            rank: Number(row.queue_rank),
            position: Number(row.queue_position),
          })
      )?.requestId ?? null,
  }));
}

export async function claimStartBindingPreparation(input: {
  receiptId: string;
  bindingId: string;
  ownerId: string;
}): Promise<boolean> {
  // The claiming process is recorded beside the owner id, so a reader can prove it gone.
  const { receiptId, bindingId, ownerId } = input;
  const params: unknown[] = [receiptId, bindingId, ownerId, JSON.stringify(currentProcessOwner)];
  // SQLite compares it as text, so in the form the put-back writes, not the dialect's `now()`.
  params.push(new Date().toISOString());
  const result = await getDatabase().query(
    `UPDATE remote_agent_start_receipt_bindings SET preparation_status = 'preparing', preparation_owner = $3, preparation_process = $4, updated_at = ${getDialect().now()}
      WHERE receipt_id = $1 AND binding_id = $2 AND preparation_status IN (${sqlInList(params, CLAIMABLE_START_BINDING_STATUSES)})
        AND (preparation_retry_at IS NULL OR preparation_retry_at <= $5)`,
    params
  );
  return result.rowCount === 1;
}

export async function completeStartBindingPreparation(
  input: PreparedBindingInput & { ownerId: string },
  limitUsedUpReceipts?: readonly SourceReceiptAcceptance[],
  limitUsedUpError?: unknown
): Promise<ResourceStartDisposition | HeldPreparation | RefusedPreparation | null> {
  const config = await loadAdmissionConfig();
  return getDatabase().withTransaction(async query => {
    nameTransaction(query, 'admission.binding_start');
    const binding = await query<Record<string, unknown> & { item_key: string | null }>(
      // Every column `readStoredIntent` reads.
      `SELECT * FROM remote_agent_start_receipt_bindings
        WHERE receipt_id = $1 AND binding_id = $2 AND preparation_status = 'preparing' AND preparation_owner = $3${getDialect().rowLock()}`,
      [input.receiptId, input.bindingId, input.ownerId]
    );
    const row = binding.rows[0];
    if (!row?.intent) return null;
    // The project preparation resolved, whatever becomes of the start below.
    await query(
      'UPDATE remote_agent_start_receipt_bindings SET codebase_id = $3 WHERE receipt_id = $1 AND binding_id = $2',
      [input.receiptId, input.bindingId, input.launch.run.codebase_id]
    );
    await lockAdmission(query);
    // Read by key: the item may have no row yet (`namedItem`).
    const holds = await (await readHoldCover(query)).keeping({
      codebaseId: input.launch.run.codebase_id,
      itemKey: await namedItemKey(query, input, row.item_key),
    });
    if (holds.length > 0) {
      // Without a `problem`: this try got past any earlier fault, and the hold is now why it waits.
      await resetStartBindingPreparation(input, query);
      return { status: 'held', holds };
    }
    // Thrown, so nothing is written here; the host records the refusal on the binding.
    const promised = await promisedBranch(query, input.launch);
    if (promised) throw new PromisedCheckoutError(promised);
    const persisted = readStoredIntent(row);
    const item = await namedItem(query, input, row.item_key);
    const counted = await countStartLimits(query, item, persisted.limit, persisted.grants, {
      ...input,
      requestId: input.launch.run.id,
      persisted,
    });
    if ('refused' in counted) {
      await query(
        `UPDATE remote_agent_start_receipt_bindings SET preparation_status = 'rejected', preparation_error = $4, forge_refusal = NULL, refusal = $5, updated_at = ${getDialect().now()}
          WHERE receipt_id = $1 AND binding_id = $2 AND preparation_owner = $3`,
        [
          input.receiptId,
          input.bindingId,
          input.ownerId,
          counted.refused,
          storedBindingRefusal('start_limit', { limit: counted.limit }),
        ]
      );
      await recordRefusalFacts(query, input);
      if (counted.limit !== undefined && item !== null) {
        if (limitUsedUpError !== undefined) throw limitUsedUpError;
        if (limitUsedUpReceipts !== undefined) {
          const project =
            input.launch.run.codebase_id === null
              ? undefined
              : { id: input.launch.run.codebase_id, key: item.key };
          for (const acceptance of limitUsedUpReceipts) {
            const projects = project
              ? new Map(acceptance.bindings.map(b => [b.launch.cwd, project]))
              : undefined;
            await insertStartReceipt(query, acceptance, undefined, undefined, projects);
          }
        }
      }
      return { status: 'refused', reason: counted.refused };
    }
    // Prepared again after a drain sent it back: its earlier request, withdrawn and detached, has
    // the start's id too and gives it up here. This process owns the preparation, so no other
    // request of the start is live.
    await query(
      "DELETE FROM remote_agent_resource_start_requests WHERE id = $1 AND status = 'withdrawn'",
      [input.launch.run.id]
    );
    const disposition = await admitResourceStartWithQuery(
      query,
      config,
      preparedBindingStart(persisted, input),
      item?.id ?? null,
      counted
    );
    await query(
      `UPDATE remote_agent_start_receipt_bindings SET preparation_status = 'complete', preparation_error = NULL, preparation_attempts = NULL, preparation_retry_at = NULL, forge_refusal = NULL, updated_at = ${getDialect().now()}
        WHERE receipt_id = $1 AND binding_id = $2 AND preparation_owner = $3`,
      [input.receiptId, input.bindingId, input.ownerId]
    );
    return disposition;
  });
}

/**
 * The item the binding mapped, else the one its receipt named, in the project preparation
 * resolved. Acceptance normally wrote it (`acceptStartReceipt`); this covers a checkout that gave
 * no project then, a binding rebuilt with another key, and a start an older binary accepted.
 */
async function namedItem(
  query: Query,
  input: PreparedBindingInput,
  bindingItemKey: string | null
): Promise<{ id: string; key: string } | null> {
  const key = await namedItemKey(query, input, bindingItemKey);
  if (!key) return null;
  return { id: await ensureItem(query, input.launch.run.codebase_id, key), key };
}

/** The key of the item `namedItem` writes, without writing it. */
async function namedItemKey(
  query: Query,
  input: PreparedBindingInput,
  bindingItemKey: string | null
): Promise<string | null> {
  if (bindingItemKey) return bindingItemKey;
  const receipt = await query<{ item_key: string | null }>(
    'SELECT item_key FROM remote_agent_start_receipts WHERE id = $1',
    [input.receiptId]
  );
  return receipt.rows[0]?.item_key ?? null;
}

export { failStartBindingPreparation } from './refused-preparation';

/**
 * See `IResourceStartStore.replaceStartBindingIntent`. `projectIdOf` reads the project of the new
 * intent's folder, null when it gives none: the recorded one then stands while the folder is the same.
 */
export async function replaceStartBindingIntent(
  input: {
    receiptId: string;
    bindingId: string;
    ownerId: string;
    intent: ResourceStartBindingIntent;
  },
  projectIdOf: (cwd: string) => Promise<string | null>
): Promise<boolean> {
  const { intent } = input;
  const projectId = await projectIdOf(intent.launch.cwd);
  const replaced = await getDatabase().query<{ intent: unknown }>(
    'SELECT intent FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1 AND binding_id = $2',
    [input.receiptId, input.bindingId]
  );
  const sameFolder = heldIntent(replaced.rows[0]?.intent)?.cwd === intent.launch.cwd;
  // The hand-off and pull-request columns are kept: a rebuilt intent carries what it was
  // recorded with. `updated_at` is kept too: while the binding prepares it is the claim's
  // time, which `listPreparingStarts` reports as `claimedAt`, and a rewrite is not a claim.
  const [stored, eventInputNames] = storableIntent(intent);
  const result = await getDatabase().query(
    `UPDATE remote_agent_start_receipt_bindings
        SET intent = $4, event_input_names = $5, item_key = $6, start_limit = $7, grants_limit = $8,
            binding_revision = $9, host_id = $10${projectId === null && sameFolder ? '' : ', codebase_id = $11'}
      WHERE receipt_id = $1 AND binding_id = $2 AND preparation_status = 'preparing' AND preparation_owner = $3`,
    [
      input.receiptId,
      input.bindingId,
      input.ownerId,
      stored,
      eventInputNames,
      intent.itemKey ?? null,
      intent.limit ? JSON.stringify(intent.limit) : null,
      intent.grants ?? null,
      intent.bindingRevision,
      intent.hostId,
      ...(projectId === null && sameFolder ? [] : [projectId]),
    ]
  );
  return result.rowCount === 1;
}

/** See `IResourceStartStore.returnQueuedStartToPreparation`. */
export async function returnQueuedStartToPreparation(
  input: QueuedBindingStart
): Promise<PreparedWorkflowLaunch | null> {
  return getDatabase().withTransaction(async query => {
    nameTransaction(query, 'admission.return_to_preparation');
    await lockAdmission(query);
    return returnToPreparation(query, input);
  });
}

type QueuedBindingStart = { requestId: string; receiptId: string; bindingId: string };

async function returnToPreparation(
  query: Query,
  input: QueuedBindingStart
): Promise<PreparedWorkflowLaunch | null> {
  const selected = await query<{ launch: unknown }>(
    `SELECT launch FROM remote_agent_resource_start_requests
      WHERE id = $1 AND status = 'queued' AND receipt_id = $2 AND binding_id = $3${getDialect().rowLock()}`,
    [input.requestId, input.receiptId, input.bindingId]
  );
  const launch = selected.rows[0] && readableLaunch(selected.rows[0].launch);
  if (!launch) return null;
  // Withdrawn, so an older binary still reads it, and its launch still names the start its id
  // finds (`findStart`). Detached from its binding: a binding's requests are joined on its receipt
  // and binding, and the request its next preparation writes is its one disposition.
  await query(
    `UPDATE remote_agent_resource_start_requests SET status = 'withdrawn', receipt_id = NULL, binding_id = NULL
      WHERE id = $1 AND status = 'queued'`,
    [input.requestId]
  );
  // An operator's grant this request used is the binding's again: its next preparation uses it.
  await query('UPDATE remote_agent_start_grants SET request_id = NULL WHERE request_id = $1', [
    input.requestId,
  ]);
  // A start an older binary recorded has no id: it keeps the one it was queued under.
  const reset = await query(
    `UPDATE remote_agent_start_receipt_bindings SET preparation_status = 'pending', preparation_owner = NULL, preparation_process = NULL, start_id = COALESCE(start_id, $3), updated_at = ${getDialect().now()}
      WHERE receipt_id = $1 AND binding_id = $2 AND preparation_status = 'complete'`,
    [input.receiptId, input.bindingId, input.requestId]
  );
  // Thrown, so the request stays queued rather than vanish beside a binding that cannot
  // be prepared again.
  if (reset.rowCount !== 1)
    throw new Error(
      `Binding '${input.bindingId}' of receipt '${input.receiptId}' is not complete; request '${input.requestId}' stays queued`
    );
  return launch;
}

/** See `IResourceStartStore.resetStartBindingPreparation`. */
export async function resetStartBindingPreparation(
  input: Parameters<IResourceStartStore['resetStartBindingPreparation']>[0],
  query: Query = (sql, params) => getDatabase().query(sql, params)
): Promise<boolean> {
  const { receiptId, bindingId, ownerId, problem = null, retry } = input;
  const result = await query(
    `UPDATE remote_agent_start_receipt_bindings SET preparation_status = 'pending', preparation_owner = NULL, preparation_process = NULL, preparation_error = $4, preparation_attempts = $5, preparation_retry_at = $6, updated_at = ${getDialect().now()}
      WHERE receipt_id = $1 AND binding_id = $2 AND preparation_status = 'preparing' AND preparation_owner = $3`,
    [receiptId, bindingId, ownerId, problem, retry?.attempts ?? null, retry?.at ?? null]
  );
  return result.rowCount === 1;
}
