/**
 * Reads of the starts waiting to start: unprepared and preparing bindings, queued requests and
 * the run limit, each as admission would decide it now. The holds themselves are in `holds.ts`.
 */
import { z } from 'zod';
import type {
  HeldStart,
  ItemsLimitedStart,
  RunHeldStart,
  StartNotPrepared,
  UsageLimitedStart,
} from '@archon/workflows/resource-start-store';
import {
  CLAIMABLE_START_BINDING_STATUSES,
  OWED_START_BINDING_STATUSES,
  resourceStartBindingIntentSchema,
} from '@archon/workflows/schemas/resource-start';
import { retryOverdueAt } from '@archon/workflows/schemas/preparation-retry';
import type { RunLimitState } from '@archon/workflows/schemas/run-limit';
import type { StartPlace } from '../workflows/start-project';
import { getDatabase } from './connection';
import { sqlInList } from './sql-in-list';
import { readAdmissionFacts, type AdmissionFacts, type TransactionQuery } from './resource-slots';
import { readHoldCover, readHoldsNow } from './holds';
import {
  readDrainableStarts,
  readItemsLimitedStarts,
  readRunHeldStarts,
  readRunLimitWaiting,
  readUsageLimitedStarts,
} from './run-room';
import { parseStoredJson, storedWorkflowName } from './stored-intent';
import { toIsoTimestamp } from './timestamps';
import { queueRankCtes, queueOrderSql } from './item-priorities';
import { startBindingsFrom } from './start-bindings-sql';
import { storedRetry } from './start-receipt-reads';
import { storedStartCause } from './item-step';
import { parseProcessOwner, type ProcessOwner } from '@archon/paths/process-owner';
import { loadAdmissionConfig, type AdmissionConfig } from '../config/concurrency-config';

/**
 * The run limit, how many run trees count against it and the queued starts only it holds now
 * (`readRunLimitWaiting`); null when no limit is set. Read from the decision the drain admits
 * from, in one read-only snapshot (`readAdmissionReport`), so a start reported waiting is one
 * the next drain would hold as of that snapshot; an admission still in flight can make it
 * momentarily stale.
 */
async function getRunLimit(): Promise<RunLimitState | null> {
  const config = await loadAdmissionConfig();
  if (config.runLimit() === undefined) return null;
  return readAdmissionReport(readRunLimitWaiting, config);
}

/**
 * The queued starts a provider's usage limit holds now, read as `getRunLimit` reads; with
 * `itemId`, those on that item. Whether a limit holds one is decided with the queue around it, so
 * an item's read makes the whole decision, and none for an item that has nothing queued.
 */
async function listUsageLimitedStarts(itemId?: string): Promise<UsageLimitedStart[]> {
  if (itemId !== undefined) {
    const queued = await getDatabase().query(
      "SELECT 1 FROM remote_agent_resource_start_requests WHERE item_id = $1 AND status = 'queued' LIMIT 1",
      [itemId]
    );
    if (queued.rows.length === 0) return [];
  }
  const held = await readAdmissionReport(readUsageLimitedStarts, await loadAdmissionConfig());
  return itemId === undefined ? held : held.filter(start => start.itemId === itemId);
}

/** The queued starts an items limit holds now, read as `getRunLimit` reads; nothing without one. */
async function listItemsLimitedStarts(): Promise<ItemsLimitedStart[]> {
  const config = await loadAdmissionConfig();
  return config.itemLimits().size === 0 ? [] : readAdmissionReport(readItemsLimitedStarts, config);
}

/** The queued starts that wait for a run now, read as `getRunLimit` reads. */
async function listRunHeldStarts(): Promise<RunHeldStart[]> {
  return readAdmissionReport(readRunHeldStarts, await loadAdmissionConfig());
}

/** The queued starts their next drain would admit now, read as `getRunLimit` reads. */
async function listDrainableStarts(): Promise<string[]> {
  return readAdmissionReport(readDrainableStarts, await loadAdmissionConfig());
}

/** The store's reports of what the next drain decides, each from the drain's own decision. */
export const admissionReports = {
  getRunLimit,
  listUsageLimitedStarts,
  listItemsLimitedStarts,
  listRunHeldStarts,
  listDrainableStarts,
};

/**
 * A report read from the admission decision in a read-only transaction: it takes no
 * `lockAdmission` or slot lock, waits on no writer, and leaves dead holders in place for
 * admission to release. On SQLite it still queues behind this process's earlier database calls
 * (`SqliteAdapter.serialize`).
 */
function readAdmissionReport<T>(
  read: (query: TransactionQuery, facts: AdmissionFacts, options: { readOnly: true }) => Promise<T>,
  config: AdmissionConfig
): Promise<T> {
  return getDatabase().withTransaction(
    async query => read(query, await readAdmissionFacts(query, config), { readOnly: true }),
    { readOnly: true }
  );
}

// Stripped, not strict like its owner, so a start whose intent a newer binary extended still lists.
const heldIntentSchema = z.object({
  launch: resourceStartBindingIntentSchema.shape.launch
    .pick({ cwd: true, workflowName: true })
    .strip(),
});

/** The stored intent's workflow and checkout, or null when it does not read. */
export function heldIntent(intent: unknown): { workflow: string; cwd: string } | null {
  try {
    const parsed = heldIntentSchema.safeParse(parseStoredJson(intent));
    return parsed.success
      ? { workflow: parsed.data.launch.workflowName, cwd: parsed.data.launch.cwd }
      : null;
  } catch {
    // Malformed JSON: the start is still listed, without its workflow.
    return null;
  }
}

/** A binding a process is preparing, as stored; `store-adapter` places it in its project. */
export interface PreparingBinding {
  startId: string | null;
  receiptId: string;
  bindingId: string;
  codebaseId: string | null;
  hostId: string | null;
  ownerId: string;
  preparer: ProcessOwner | null;
  workflow: string | null;
  cwd: string | null;
  itemKey: string | null;
  claimedAt: string;
}

/**
 * Every binding a process is preparing now (`preparation_status = 'preparing'`), with the
 * process that claimed it, oldest update first. A claim by an older binary records none, and a
 * record that does not read is treated the same: such a preparer can never be proven gone.
 * Exported, with `heldStartsQuery`, so the index test in `sqlite-migrations.test.ts` explains the
 * statements that ship, not copies of them. With `itemKey`, only the bindings naming it.
 */
export const preparingBindingsSql = (
  params: unknown[],
  itemKey?: string
): string => `SELECT b.receipt_id, b.binding_id, b.start_id, b.codebase_id, b.host_id, b.intent, b.item_key,
            b.preparation_owner, b.preparation_process, b.updated_at, r.item_key AS receipt_item_key
       ${startBindingsFrom(params, itemKey)} b.preparation_status = 'preparing' AND b.preparation_owner IS NOT NULL
      ORDER BY b.updated_at, b.binding_id`;

export async function listPreparingBindings(itemKey?: string): Promise<PreparingBinding[]> {
  const params: unknown[] = [];
  const rows = await getDatabase().query<{
    receipt_id: string;
    binding_id: string;
    start_id: string | null;
    codebase_id: string | null;
    host_id: string | null;
    intent: unknown;
    item_key: string | null;
    receipt_item_key: string | null;
    preparation_owner: string | null;
    preparation_process: unknown;
    updated_at: string | Date;
  }>(preparingBindingsSql(params, itemKey), params);
  return rows.rows.map(row => {
    const intent = heldIntent(row.intent);
    return {
      startId: row.start_id,
      receiptId: String(row.receipt_id),
      bindingId: row.binding_id,
      codebaseId: row.codebase_id,
      hostId: row.host_id,
      ownerId: String(row.preparation_owner),
      preparer: storedPreparer(row.preparation_process),
      workflow: intent?.workflow ?? null,
      cwd: intent?.cwd ?? null,
      itemKey: row.item_key ?? row.receipt_item_key,
      claimedAt: toIsoTimestamp(row.updated_at),
    };
  });
}

function storedPreparer(stored: unknown): ProcessOwner | null {
  if (stored == null) return null;
  try {
    return parseProcessOwner(parseStoredJson(stored), 'remote_agent_start_receipt_bindings');
  } catch {
    // Unreadable is unknown, never gone: the start is listed nowhere as lost.
    return null;
  }
}

/** The read behind `listUnpreparedStarts`, named so a test can explain it. */
export const unpreparedStartsSql = (
  params: unknown[],
  itemKey: string
): string => `SELECT CAST(b.receipt_id AS TEXT) AS receipt_id, b.binding_id, b.start_id, b.codebase_id, b.intent,
            r.received_at, r.source_instance_id, r.source_actor
       ${startBindingsFrom(params, itemKey)} r.outcome = 'matched'
        AND b.preparation_status IN (${sqlInList(params, OWED_START_BINDING_STATUSES)})
      ORDER BY b.created_at, b.binding_id`;

/**
 * The bindings on item key `itemKey` whose start is still owed: waiting to be prepared or being
 * prepared, under the install hold or not. Each carries what says which project it is in, which
 * `store-adapter` resolves, and its cause. Its role is `unprepared` (`item-step.ts`):
 * nothing records one before preparation.
 */
export async function listUnpreparedStarts(itemKey: string): Promise<
  {
    startId: string | null;
    receiptId: string;
    bindingId: string;
    workflow: string | null;
    receivedAt: string;
    codebaseId: string | null;
    cwd: string | null;
    cause: ReturnType<typeof storedStartCause>;
  }[]
> {
  const params: unknown[] = [];
  const rows = await getDatabase().query<{
    receipt_id: string;
    binding_id: string;
    start_id: string | null;
    codebase_id: string | null;
    intent: unknown;
    received_at: string | Date;
    source_instance_id: string;
    source_actor: unknown;
  }>(unpreparedStartsSql(params, itemKey), params);
  return rows.rows.map(row => {
    const intent = heldIntent(row.intent);
    return {
      startId: row.start_id,
      receiptId: row.receipt_id,
      bindingId: row.binding_id,
      workflow: intent?.workflow ?? null,
      receivedAt: toIsoTimestamp(row.received_at),
      codebaseId: row.codebase_id,
      cwd: intent?.cwd ?? null,
      cause: storedStartCause({
        id: row.receipt_id,
        sourceInstanceId: row.source_instance_id,
        sourceActor: row.source_actor,
      }),
    };
  });
}

/**
 * Every start waiting to be prepared, oldest first, or only those whose last try a fault
 * stopped, or that name `itemKey`; exported for the index test.
 */
export function heldStartsQuery({
  stopped = false,
  itemKey,
}: {
  stopped?: boolean;
  itemKey?: string;
} = {}): { sql: string; params: string[] } {
  const params: string[] = [];
  const sql = `SELECT b.receipt_id, b.binding_id, b.start_id, b.codebase_id, b.host_id, b.intent, b.item_key, b.preparation_status, b.preparation_error,
            b.preparation_attempts, b.preparation_retry_at,
            r.item_key AS receipt_item_key, r.received_at
       ${startBindingsFrom(params, itemKey)} b.preparation_status IN (${sqlInList(params, CLAIMABLE_START_BINDING_STATUSES)})${stopped ? ' AND b.preparation_error IS NOT NULL' : ''}
      ORDER BY b.created_at, b.binding_id`;
  return { sql, params };
}

/** A start waiting to be prepared, as stored, before its project or the holds on it are read. */
export type WaitingBinding = Omit<Extract<HeldStart, { kind: 'trigger' }>, 'holds'>;

/** The bindings `heldStartsQuery` selects. */
export async function listWaitingBindings(
  options?: Parameters<typeof heldStartsQuery>[0]
): Promise<WaitingBinding[]> {
  const { sql, params } = heldStartsQuery(options);
  const bindings = await getDatabase().query<{
    receipt_id: string;
    binding_id: string;
    start_id: string | null;
    codebase_id: string | null;
    host_id: string | null;
    intent: unknown;
    item_key: string | null;
    preparation_status: string;
    preparation_error: string | null;
    preparation_attempts: number | null;
    preparation_retry_at: string | Date | null;
    receipt_item_key: string | null;
    received_at: string | Date;
  }>(sql, params);
  return bindings.rows.map(row => {
    const intent = heldIntent(row.intent);
    return {
      kind: 'trigger',
      startId: row.start_id,
      receiptId: String(row.receipt_id),
      bindingId: row.binding_id,
      codebaseId: row.codebase_id,
      hostId: row.host_id,
      workflow: intent?.workflow ?? null,
      cwd: intent?.cwd ?? null,
      itemKey: row.item_key ?? row.receipt_item_key,
      receivedAt: toIsoTimestamp(row.received_at),
      problem: row.preparation_error,
      retry: storedRetry(row),
    };
  });
}

/**
 * The waiting bindings, each with what a hold is decided on besides its item key: its project
 * (`projectKeyOf`, null when it has none), resolved before the holds are read.
 */
async function placedWaitingBindings(
  options: Parameters<typeof heldStartsQuery>[0],
  projectKeyOf: (place: StartPlace) => Promise<string | null>
) {
  return Promise.all(
    (await listWaitingBindings(options)).map(async start => ({
      start,
      projectKey: await projectKeyOf(start),
    }))
  );
}

/** See `IResourceStartStore.listStartsNotPrepared`; `projectKeyOf` as `listHeldStarts` takes it. */
export async function listStartsNotPrepared(
  projectKeyOf: (place: StartPlace) => Promise<string | null>
): Promise<StartNotPrepared[]> {
  const waiting = await placedWaitingBindings({ stopped: true }, projectKeyOf);
  if (waiting.length === 0) return [];
  return readHoldsNow(async query => {
    const cover = await readHoldCover(query);
    const starts: StartNotPrepared[] = [];
    for (const { start, projectKey } of waiting) {
      const { startId, receiptId, bindingId, hostId, workflow, receivedAt, itemKey } = start;
      const { problem: reason, retry } = start;
      if (hostId === null || reason === null) continue;
      if (retry !== null && retryOverdueAt(retry) > Date.now()) continue;
      if ((await cover.keeping({ projectKey, itemKey })).length > 0) continue;
      starts.push({ startId, receiptId, bindingId, hostId, workflow, reason, receivedAt });
    }
    return starts;
  });
}

const queuedPlaceSchema = z.object({
  run: z.object({ codebase_id: z.string() }).strip(),
});

/** The codebase of a queued request's stored launch, or null when it does not read. */
function queuedCodebase(launch: unknown): string | null {
  try {
    const parsed = queuedPlaceSchema.safeParse(parseStoredJson(launch));
    return parsed.success ? parsed.data.run.codebase_id : null;
  } catch {
    // Malformed JSON: the start is listed, kept only by the holds that keep every start.
    return null;
  }
}

/** Every start waiting to start, with the holds that keep each now. */
export async function listHeldStarts(
  projectKeyOf: (place: StartPlace) => Promise<string | null>
): Promise<HeldStart[]> {
  const triggers = await placedWaitingBindings({}, projectKeyOf);
  const queued = await getDatabase().query<{
    id: string;
    host_id: string;
    resource_key: string;
    launch: unknown;
    item_id: string | null;
    created_at: string | Date;
  }>(
    `WITH RECURSIVE ${queueRankCtes()}
     SELECT r.id, r.host_id, r.resource_key, r.launch, r.item_id, r.created_at
       FROM remote_agent_resource_start_requests r WHERE r.status = 'queued'
      ORDER BY ${queueOrderSql('r')}`
  );
  return readHoldsNow(async query => {
    const cover = await readHoldCover(query);
    const held: HeldStart[] = [];
    for (const { start, projectKey } of triggers)
      held.push({
        ...start,
        holds: await cover.keeping({ projectKey, itemKey: start.itemKey }),
      });
    for (const row of queued.rows)
      held.push({
        kind: 'queued',
        startId: String(row.id),
        requestId: String(row.id),
        hostId: row.host_id,
        resource: row.resource_key,
        workflow: storedWorkflowName(row.launch),
        queuedAt: toIsoTimestamp(row.created_at),
        holds: await cover.keeping({
          codebaseId: queuedCodebase(row.launch),
          itemId: row.item_id === null ? null : String(row.item_id),
        }),
      });
    return held;
  });
}
