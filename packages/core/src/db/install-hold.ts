/**
 * The install hold (`archon hold set|lift`): one row, present while no new run may be
 * admitted. Setting or lifting it takes `lockAdmission`. Every admission point reads it in
 * its own transaction under the same lock: exclusive, except for a hand start's claim that
 * only the hold decides (no item and no run limit, `decideClaim`), which takes it
 * shared so those claims do not queue behind each other. Either way an admission and a hold
 * are ordered: none commits after the hold is set, and a start the hold turned back is pending
 * again before the lift commits.
 */
import { z } from 'zod';
import type { HeldStart, UsageLimitedStart } from '@archon/workflows/resource-start-store';
import {
  type InstallHold,
  resourceStartBindingIntentSchema,
} from '@archon/workflows/schemas/resource-start';
import type { RunLimitState } from '@archon/workflows/schemas/run-limit';
import { getDatabase } from './connection';
import {
  INSTALL_HOLD_ID,
  lockAdmission,
  readInstallHold,
  type TransactionQuery,
} from './resource-slots';
import { readRunLimitWaiting, readUsageLimitedStarts } from './run-room';
import { parseStoredJson } from './stored-intent';
import { storedWorkflowName } from './resource-starts';
import { toHydratedTimestamp } from './timestamps';
import { PRIORITY_ITEMS_CTE, queueOrderSql } from './item-priorities';
import { storedStartCause } from './item-step';
import { parseProcessOwner, type ProcessOwner } from '@archon/paths/process-owner';
import { loadRunLimit } from '../config/concurrency-config';

export async function getInstallHold(): Promise<InstallHold | null> {
  const db = getDatabase();
  return readInstallHold(db.query.bind(db));
}

/**
 * The run limit, how many run trees count against it and the queued starts only it holds now
 * (`readRunLimitWaiting`); null when no limit is set. Read from the decision the drain admits
 * from, so a start reported waiting is one the next drain holds. On PostgreSQL it is read
 * under `lockAdmission`. On SQLite it is a read-only snapshot that does not wait on another
 * connection's writer lock: it skips the slot locks and dead-holder releases admission takes.
 * It still queues behind this process's earlier database calls (`SqliteAdapter.serialize`).
 */
export async function getRunLimit(): Promise<RunLimitState | null> {
  if ((await loadRunLimit()) === undefined) return null;
  return readAdmissionReport(readRunLimitWaiting);
}

/** The queued starts a provider's usage limit holds now, read as `getRunLimit` reads. */
export function listUsageLimitedStarts(): Promise<UsageLimitedStart[]> {
  return readAdmissionReport(readUsageLimitedStarts);
}

/**
 * A report read from the admission decision: under `lockAdmission` on PostgreSQL, a read-only
 * snapshot on SQLite (see `getRunLimit`).
 */
function readAdmissionReport<T>(
  read: (query: TransactionQuery, options: { readOnly?: boolean }) => Promise<T>
): Promise<T> {
  const db = getDatabase();
  if (db.dialect === 'sqlite')
    return db.withTransaction(query => read(query, { readOnly: true }), { readOnly: true });
  return db.withTransaction(async query => {
    await lockAdmission(query);
    return read(query, {});
  });
}

export async function setInstallHold(input: {
  setBy: string;
}): Promise<{ hold: InstallHold; alreadySet: boolean }> {
  return getDatabase().withTransaction(async query => {
    await lockAdmission(query);
    const inserted = await query(
      'INSERT INTO remote_agent_install_hold (id, set_by) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
      [INSTALL_HOLD_ID, input.setBy]
    );
    const hold = await readInstallHold(query);
    if (!hold) throw new Error('The install hold was not recorded.');
    return { hold, alreadySet: inserted.rowCount !== 1 };
  });
}

export async function liftInstallHold(): Promise<InstallHold | null> {
  return getDatabase().withTransaction(async query => {
    await lockAdmission(query);
    const hold = await readInstallHold(query);
    if (hold) await query('DELETE FROM remote_agent_install_hold WHERE id = $1', [INSTALL_HOLD_ID]);
    return hold;
  });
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
  receiptId: string;
  bindingId: string;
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
 * Exported, with `heldStartsSql`, so the index test in `sqlite-migrations.test.ts` explains the
 * statements that ship, not copies of them.
 */
export const preparingBindingsSql = `SELECT b.receipt_id, b.binding_id, b.host_id, b.intent, b.item_key,
            b.preparation_owner, b.preparation_process, b.updated_at, r.item_key AS receipt_item_key
       FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
      WHERE b.preparation_status = 'preparing' AND b.preparation_owner IS NOT NULL
      ORDER BY b.updated_at, b.binding_id`;

export async function listPreparingBindings(): Promise<PreparingBinding[]> {
  const rows = await getDatabase().query<{
    receipt_id: string;
    binding_id: string;
    host_id: string | null;
    intent: unknown;
    item_key: string | null;
    receipt_item_key: string | null;
    preparation_owner: string | null;
    preparation_process: unknown;
    updated_at: string | Date;
  }>(preparingBindingsSql);
  return rows.rows.map(row => {
    const intent = heldIntent(row.intent);
    return {
      receiptId: String(row.receipt_id),
      bindingId: row.binding_id,
      hostId: row.host_id,
      ownerId: String(row.preparation_owner),
      preparer: storedPreparer(row.preparation_process),
      workflow: intent?.workflow ?? null,
      cwd: intent?.cwd ?? null,
      itemKey: row.item_key ?? row.receipt_item_key,
      claimedAt: toHydratedTimestamp(row.updated_at).toISOString(),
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

/**
 * The bindings on item key `itemKey` that have not been prepared yet: waiting, being prepared,
 * or retrying after a preparation that failed, under the install hold or not. Each carries its
 * checkout, which `store-adapter` resolves to the item's project, and its cause. Its role is
 * `unprepared` (`item-step.ts`): nothing records one before preparation.
 */
export async function listUnpreparedStarts(itemKey: string): Promise<
  {
    receiptId: string;
    bindingId: string;
    cwd: string | null;
    cause: ReturnType<typeof storedStartCause>;
  }[]
> {
  const rows = await getDatabase().query<{
    receipt_id: string;
    binding_id: string;
    intent: unknown;
    source_instance_id: string;
    source_actor: unknown;
  }>(
    `SELECT CAST(b.receipt_id AS TEXT) AS receipt_id, b.binding_id, b.intent,
            r.source_instance_id, r.source_actor
       FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
      WHERE r.outcome = 'matched'
        AND b.preparation_status IN ('pending', 'preparing', 'failed')
        AND COALESCE(b.item_key, r.item_key) = $1
      ORDER BY b.created_at, b.binding_id`,
    [itemKey]
  );
  return rows.rows.map(row => ({
    receiptId: row.receipt_id,
    bindingId: row.binding_id,
    cwd: heldIntent(row.intent)?.cwd ?? null,
    cause: storedStartCause({
      id: row.receipt_id,
      sourceInstanceId: row.source_instance_id,
      sourceActor: row.source_actor,
    }),
  }));
}

/** Every start waiting to be prepared, oldest first; exported for the index test. */
export const heldStartsSql = `SELECT b.receipt_id, b.binding_id, b.host_id, b.intent, b.item_key,
            r.item_key AS receipt_item_key, r.received_at
       FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
      WHERE b.preparation_status IN ('pending','failed')
      ORDER BY b.created_at, b.binding_id`;

export async function listHeldStarts(): Promise<HeldStart[]> {
  const db = getDatabase();
  const bindings = await db.query<{
    receipt_id: string;
    binding_id: string;
    host_id: string | null;
    intent: unknown;
    item_key: string | null;
    receipt_item_key: string | null;
    received_at: string | Date;
  }>(heldStartsSql);
  const queued = await db.query<{
    id: string;
    host_id: string;
    resource_key: string;
    launch: unknown;
    created_at: string | Date;
  }>(
    `WITH RECURSIVE ${PRIORITY_ITEMS_CTE}
     SELECT r.id, r.host_id, r.resource_key, r.launch, r.created_at
       FROM remote_agent_resource_start_requests r WHERE r.status = 'queued'
      ORDER BY ${queueOrderSql('r')}`
  );
  return [
    ...bindings.rows.map((row): HeldStart => {
      const intent = heldIntent(row.intent);
      return {
        kind: 'trigger',
        receiptId: String(row.receipt_id),
        bindingId: row.binding_id,
        hostId: row.host_id,
        workflow: intent?.workflow ?? null,
        cwd: intent?.cwd ?? null,
        itemKey: row.item_key ?? row.receipt_item_key,
        receivedAt:
          row.received_at instanceof Date ? row.received_at.toISOString() : row.received_at,
      };
    }),
    ...queued.rows.map(
      (row): HeldStart => ({
        kind: 'queued',
        requestId: String(row.id),
        hostId: row.host_id,
        resource: row.resource_key,
        workflow: storedWorkflowName(row.launch),
        queuedAt: toHydratedTimestamp(row.created_at).toISOString(),
      })
    ),
  ];
}
