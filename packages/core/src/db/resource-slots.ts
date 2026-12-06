import { z } from 'zod';
import { activeWorkflowPathHolderCondition, liveRunCondition } from './workflow-run-reads';
import {
  capacityWaiters,
  recordedResourceCapacity,
  heldCheckouts,
  type ReusableCheckout,
  type ResourceSlotOccupancy,
  type QueuedStart,
} from '@archon/workflows/resource-start-store';
import {
  preparedWorkflowLaunchSchema,
  type InstallHold,
  type PreparedWorkflowLaunch,
} from '@archon/workflows/schemas/resource-start';
import type { RunLimit } from '@archon/workflows/schemas/run-limit';
import { itemHolder, itemHolders, type ItemRunRow } from '@archon/workflows/item-hold';
import { InstallHeldError, RunLimitError, WorkflowItemHeldError } from '@archon/workflows/store';
import { toHydratedTimestamp } from './timestamps';
import { PRIORITY_ITEMS_CTE, queueOrderSql, readPriorityItems } from './item-priorities';
/**
 * Keyed resource slots: a durable counting lock with typed holders.
 *
 * A slot admits up to `capacity` live holders. Callers run these helpers inside one
 * database transaction, lock the slot first, then decide. A holder is released when
 * the thing it names reaches a terminal state, or explicitly by its owner; release is
 * read from authoritative state inside the slot lock, never from elapsed time, so a
 * live holder is never declared dead. Waiters and their FIFO order belong to the
 * caller, because a waiter carries the caller's own payload (a start request carries
 * its prepared launch, a capacity waiter is a paused run).
 *
 * Holder kinds and their liveness:
 * - `run`: a workflow run, live until the run is terminal or gone, or until the run,
 *   paused at a pause `continuablePauseCursor` names, gives its slot back
 *   (`releasePausedRunSlot`). A run released for an unreadable source keeps it.
 * - `attempt`: one provider attempt, released by its owner when the provider stream
 *   has closed, or here when its owner process is provably gone (`@archon/paths/process-owner`).
 */
import {
  TERMINAL_WORKFLOW_STATUSES,
  type WorkflowRunStatus,
} from '@archon/workflows/schemas/workflow-run';
import { loadResourceCapacities, loadRunLimit } from '../config/concurrency-config';
import { getDatabase, getDatabaseType, getDialect } from './connection';
import { parseJsonObject } from './workflow-run-normalization';
import { getLog } from './workflow-run-shared';
import {
  isOwnerProvablyGone,
  parseProcessOwner,
  type ProcessOwner,
} from '@archon/paths/process-owner';

export type TransactionQuery = Parameters<
  Parameters<ReturnType<typeof getDatabase>['withTransaction']>[0]
>[0];

/** A new kind adds its liveness rule to `readSlotHolders`. */
export type ResourceSlotHolder =
  | { kind: 'run'; id: string }
  | { kind: 'attempt'; id: string; owner: ProcessOwner };

// For a lookup of one run by id, where the primary key is the access path. Reads of the live
// runs as a set use `liveRunCondition()` instead, whose positive form steers both planners to
// the live-run indexes; here it would steer Postgres off the key onto them.
const terminalList = TERMINAL_WORKFLOW_STATUSES.map(status => `'${status}'`).join(', ');

const ADMISSION_LOCK_KEY = 1797;

/**
 * Serialize admission decisions for the rest of the transaction. Different resource rows
 * can reserve the same checkout, and starts of one workflow on one item can name different
 * resources, so one lock covers every slot. A claim decided by the install hold alone takes
 * it shared (`claimAdmissionRefusal`). On SQLite every transaction already holds the
 * database's write lock from BEGIN.
 */
export async function lockAdmission(query: TransactionQuery): Promise<void> {
  if (getDatabaseType() === 'postgresql')
    await query(`SELECT pg_advisory_xact_lock(${ADMISSION_LOCK_KEY})`);
}

/**
 * Non-terminal top-level runs on an item, oldest first, for the item rule (`itemHolders`).
 * `itemId` narrows to one item. Read under `lockAdmission`. SQLite is told to read the live runs
 * (`idx_workflow_runs_live`): it would otherwise search `idx_workflow_runs_item_started` by
 * `item_id`, which also holds every terminal run of a long-lived item.
 */
export async function liveItemRuns(
  query: TransactionQuery,
  itemId?: string
): Promise<ItemRunRow[]> {
  const rows = await query<{
    id: string;
    workflow_name: string;
    item_id: string;
    status: WorkflowRunStatus;
    admitted: boolean | number;
  }>(
    `SELECT w.id, w.workflow_name, w.item_id, w.status,
       EXISTS (
         SELECT 1 FROM remote_agent_resource_start_requests q
          WHERE q.id = w.id AND q.status = 'admitted'
       ) AS admitted
       FROM remote_agent_workflow_runs w${getDialect().indexedBy('idx_workflow_runs_live')}
      WHERE w.item_id IS NOT NULL AND w.parent_run_id IS NULL
        AND ${liveRunCondition('w')}${itemId === undefined ? '' : ' AND w.item_id = $1'}
      ORDER BY w.started_at, w.id`,
    itemId === undefined ? [] : [itemId]
  );
  return rows.rows.map(row => ({
    id: String(row.id),
    workflow_name: row.workflow_name,
    item_id: String(row.item_id),
    status: row.status,
    admitted: Boolean(row.admitted),
  }));
}

/**
 * The refusal for claiming or resuming `runId` now: another run of its workflow holds its
 * item. Only a top-level run on an item in one of `statuses` is checked, and only then is
 * `lockAdmission` taken, so the read and the caller's write are one admission decision.
 */
export async function heldItemRefusal(
  query: TransactionQuery,
  runId: string,
  statuses: readonly WorkflowRunStatus[]
): Promise<WorkflowItemHeldError | undefined> {
  const run = (
    await query<{ workflow_name: string; item_id: string; status: WorkflowRunStatus; key: string }>(
      `SELECT w.workflow_name, w.item_id, w.status, i.key
         FROM remote_agent_workflow_runs w JOIN remote_agent_items i ON i.id = w.item_id
        WHERE w.id = $1 AND w.parent_run_id IS NULL`,
      [runId]
    )
  ).rows[0];
  if (!run || !statuses.includes(run.status)) return undefined;
  await lockAdmission(query);
  const itemId = String(run.item_id);
  // Leave `runId` out before choosing the oldest holder: an admitted pending run holds the
  // item itself and would otherwise hide a newer holder (one an older binary admitted).
  const others = (await liveItemRuns(query, itemId)).filter(other => other.id !== runId);
  const holder = itemHolder(itemHolders(others), {
    runId,
    workflow: run.workflow_name,
    itemId,
  });
  return holder === undefined
    ? undefined
    : new WorkflowItemHeldError(runId, holder, run.workflow_name, run.key);
}

// One hold per install. The key leaves room for a scoped hold without a table change.
export const INSTALL_HOLD_ID = 'install';

interface InstallHoldRow {
  set_by: string;
  set_at: string | Date;
}

export async function readInstallHold(query: TransactionQuery): Promise<InstallHold | null> {
  const row = (
    await query<InstallHoldRow>(
      'SELECT set_by, set_at FROM remote_agent_install_hold WHERE id = $1',
      [INSTALL_HOLD_ID]
    )
  ).rows[0];
  return row ? { setBy: row.set_by, setAt: toHydratedTimestamp(row.set_at).toISOString() } : null;
}

/**
 * The refusal for claiming run `runId` now, or undefined when it may start: the install hold,
 * then the item rule, then the run limit, so a start the run limit refuses waits for nothing
 * else. The hold applies to a pending top-level run that nothing admitted (it has no start
 * request); a run admitted before the hold, and a child of a running parent, are not new work
 * and are never held. Only a run still pending once the locks are held is checked against the
 * limit: a start cancelled while it waits learns that from the claim.
 *
 * This owns how a claim takes the admission lock, and so which decision is made under it. A
 * hand start with no item, on an install with no run limit, is decided by the hold alone: it
 * holds the lock shared (`shareAdmissionWithoutLimit`), so such claims do not queue behind each
 * other, and the hold's writers take it exclusive, so none commits after the hold. Every other
 * claim decides under the exclusive lock, as every other admission point does.
 */
export async function claimAdmissionRefusal(
  query: TransactionQuery,
  runId: string
): Promise<InstallHeldError | WorkflowItemHeldError | RunLimitError | undefined> {
  const run = (
    await query<{ item_id: string | null }>(
      `SELECT w.item_id FROM remote_agent_workflow_runs w
        WHERE w.id = $1 AND w.status = 'pending' AND w.parent_run_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM remote_agent_resource_start_requests q WHERE q.id = w.id)`,
      [runId]
    )
  ).rows[0];
  if (run !== undefined) {
    if (run.item_id === null && (await shareAdmissionWithoutLimit(query)))
      return holdRefusal(query);
    await lockAdmission(query);
    const held = await holdRefusal(query);
    if (held) return held;
  }
  const item = await heldItemRefusal(query, runId, ['pending']);
  if (item) return item;
  const pending = await query(
    "SELECT 1 FROM remote_agent_workflow_runs WHERE id = $1 AND status = 'pending'",
    [runId]
  );
  return pending.rows.length > 0 ? runLimitRefusal(query, runId) : undefined;
}

async function holdRefusal(query: TransactionQuery): Promise<InstallHeldError | undefined> {
  const hold = await readInstallHold(query);
  return hold ? new InstallHeldError(hold) : undefined;
}

/**
 * On PostgreSQL, take the admission lock shared and keep it when no run limit is set once it is
 * held (true). The limit is read after the lock is granted, as `runLimitRefusal` reads it under
 * the exclusive lock, so a limit written while the claim waited still decides the claim. When a
 * limit is set, or its config cannot be read, rolling back to the savepoint taken before the
 * lock releases it, and false tells the caller to take `lockAdmission` and decide again:
 * advisory locks do not upgrade, and exclusive after shared deadlocks with another holder doing
 * the same. A config error is then reported by `runLimitRefusal`, after the hold. On SQLite,
 * false: the write lock from BEGIN already orders everything.
 */
async function shareAdmissionWithoutLimit(query: TransactionQuery): Promise<boolean> {
  if (getDatabaseType() !== 'postgresql') return false;
  await query('SAVEPOINT admission_shared');
  await query(`SELECT pg_advisory_xact_lock_shared(${ADMISSION_LOCK_KEY})`);
  const unlimited = await loadRunLimit().then(
    limit => limit === undefined,
    () => false
  );
  if (!unlimited) await query('ROLLBACK TO SAVEPOINT admission_shared');
  return unlimited;
}

/**
 * Withdraw the queued request of run `id`, in the transaction that ends the run: only a queued
 * resume has a run beside a queued request, and no reader of the queue may see it once the
 * run has ended.
 */
export async function withdrawQueuedRunRequest(query: TransactionQuery, id: string): Promise<void> {
  await query(
    "UPDATE remote_agent_resource_start_requests SET status = 'withdrawn' WHERE id = $1 AND status = 'queued'",
    [id]
  );
}

/**
 * Admit the queued request `id` onto `resource`: it becomes admitted and its run takes a slot.
 * Throws when the request is no longer queued, so no slot is taken for it.
 */
export async function admitQueuedRequest(
  query: TransactionQuery,
  resource: string,
  id: string
): Promise<void> {
  const updated = await query(
    `UPDATE remote_agent_resource_start_requests
        SET status = 'admitted', admitted_at = ${getDialect().now()}, blocker_run_id = NULL
      WHERE id = $1 AND status = 'queued'`,
    [id]
  );
  if (updated.rowCount !== 1) throw new Error(`Resource start request '${id}' is not queued`);
  await addResourceSlotHolder(query, resource, { kind: 'run', id });
}

/**
 * A queue position after every request recorded so far, for a request queued again at the
 * tail (a queued resume). `queue_position` is a sequence on PostgreSQL and SQLite's
 * AUTOINCREMENT rowid, so a later insert still takes a larger one.
 */
export function nextQueuePositionSql(): string {
  return getDatabaseType() === 'postgresql'
    ? "nextval(pg_get_serial_sequence('remote_agent_resource_start_requests', 'queue_position'))"
    : `(SELECT MAX(COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'remote_agent_resource_start_requests'), 0),
         (SELECT COALESCE(MAX(queue_position), 0) FROM remote_agent_resource_start_requests)) + 1)`;
}

/**
 * The run trees that count against the run limit, as their roots' ids, oldest first. A tree is
 * a top-level run and its `workflow:` sub-runs. It counts from its root's admission until every
 * run in it is terminal, whatever its runs are doing (pending, running, paused, resumed), so
 * nothing inside the tree can free or lose its place. The one non-terminal run that does not
 * make its tree count is a pending root nothing admitted: a queued or skipped bound start, or
 * a hand start before its claim. A sub-run is admitted when it is created (`createWorkflowRun`
 * asks `runLimitRefusal` for its parent), so a pending sub-run only ever stands in a tree that
 * already counted or took room.
 */
export async function countedTrees(query: TransactionQuery): Promise<string[]> {
  const counted = await query<{ id: string }>(
    `WITH RECURSIVE up(id, parent_run_id, started_at) AS (
       SELECT w.id, w.parent_run_id, w.started_at FROM remote_agent_workflow_runs w
        WHERE ${liveRunCondition('w')}
          AND NOT (w.parent_run_id IS NULL AND w.status = 'pending' AND NOT EXISTS (
            SELECT 1 FROM remote_agent_resource_start_requests q
             WHERE q.id = w.id AND q.status = 'admitted'))
       UNION
       -- Primary-key lookups, not a join: Postgres plans a join on the tree, here or to read
       -- the roots, as a hash of the whole run table. parent_run_id is a foreign key, so the
       -- parent row exists.
       SELECT up.parent_run_id,
              (SELECT p.parent_run_id FROM remote_agent_workflow_runs p WHERE p.id = up.parent_run_id),
              (SELECT p.started_at FROM remote_agent_workflow_runs p WHERE p.id = up.parent_run_id)
         FROM up WHERE up.parent_run_id IS NOT NULL
     )
     SELECT id FROM up WHERE parent_run_id IS NULL ORDER BY started_at, id`
  );
  return counted.rows.map(row => String(row.id));
}

/** The root of the run tree `runId` belongs to. */
async function treeRoot(query: TransactionQuery, runId: string): Promise<string | undefined> {
  const root = await query<{ id: string }>(
    `WITH RECURSIVE up(id, parent_run_id) AS (
       SELECT id, parent_run_id FROM remote_agent_workflow_runs WHERE id = $1
       UNION
       SELECT p.id, p.parent_run_id FROM remote_agent_workflow_runs p
         JOIN up ON p.id = up.parent_run_id
     )
     SELECT id FROM up WHERE parent_run_id IS NULL`,
    [runId]
  );
  return root.rows[0] === undefined ? undefined : String(root.rows[0].id);
}

/**
 * The run limit (`concurrency.runs`), how many run trees count against it (`countedTrees`) and
 * the oldest one's root. Null when no limit is set. Read under `lockAdmission` by every
 * admission point, so the config is read fresh each time.
 */
export async function readRunLimit(
  query: TransactionQuery
): Promise<(RunLimit & { oldest: string | undefined }) | null> {
  const limit = await loadRunLimit();
  if (limit === undefined) return null;
  const trees = await countedTrees(query);
  return { limit, live: trees.length, oldest: trees[0] };
}

/**
 * The one rule for whether run `runId` may execute now under the run limit: it passes while
 * its tree already counts (`countedTrees`), since it executes inside its tree's place, and
 * otherwise needs `live < limit`. Every admission point asks it: a hand start's claim or
 * resource admission, a sub-run's creation (asked for its parent), every resume and a
 * cancelled sub-run's recovery. An admitted root, any sub-run of a counted tree, and a paused
 * root therefore pass; a hand start, a failed tree's resume, and a sub-run created or recovered
 * after its whole tree ended need room. The caller asks only for a run it is about to make
 * execute or create. Takes `lockAdmission` only when a
 * limit is set, so an install without one decides claims and resumes as it did before.
 */
export async function runLimitRefusal(
  query: TransactionQuery,
  runId: string
): Promise<RunLimitError | undefined> {
  const limit = await loadRunLimit();
  if (limit === undefined) return undefined;
  await lockAdmission(query);
  const trees = await countedTrees(query);
  const root = await treeRoot(query, runId);
  if (root !== undefined && trees.includes(root)) return undefined;
  return trees.length >= limit ? new RunLimitError({ limit, live: trees.length }) : undefined;
}

/**
 * Create the slot if needed and take its lock for the rest of the transaction, then
 * return its recorded capacity. A `declaredCapacity` replaces the recorded one. Reads no
 * config, so releasing a slot never depends on the install config being readable.
 */
export async function lockResourceSlot(
  query: TransactionQuery,
  resource: string,
  declaredCapacity?: number
): Promise<{ capacity: number }> {
  const recorded = recordedResourceCapacity(undefined, declaredCapacity);
  await query(
    `INSERT INTO remote_agent_resource_slots (resource_key, capacity) VALUES ($1, $2)
       ON CONFLICT(resource_key) DO ${
         declaredCapacity === undefined ? 'NOTHING' : 'UPDATE SET capacity = excluded.capacity'
       }`,
    [resource, recorded]
  );
  // A no-op write takes SQLite's writer lock and PostgreSQL's row lock before any read.
  await query(
    'UPDATE remote_agent_resource_slots SET resource_key = resource_key WHERE resource_key = $1',
    [resource]
  );
  return { capacity: await recordedSlotCapacity(query, resource) };
}

/** The slot's recorded capacity, or the default for a slot not created yet. */
async function recordedSlotCapacity(query: TransactionQuery, resource: string): Promise<number> {
  const slot = await query<{ capacity: number | string }>(
    'SELECT capacity FROM remote_agent_resource_slots WHERE resource_key = $1',
    [resource]
  );
  const stored = slot.rows[0]?.capacity;
  return recordedResourceCapacity(stored === undefined ? undefined : Number(stored), undefined);
}

/** The capacity admission uses now: the install config's number for the resource wins over `fallback`. */
export async function admissionCapacity(resource: string, fallback: number): Promise<number> {
  return (await loadResourceCapacities()).get(resource) ?? fallback;
}

/** `lockResourceSlot`, returning the capacity admission uses now (`admissionCapacity`). */
export async function lockResourceSlotForAdmission(
  query: TransactionQuery,
  resource: string,
  declaredCapacity?: number
): Promise<{ capacity: number }> {
  const { capacity } = await lockResourceSlot(query, resource, declaredCapacity);
  return { capacity: await admissionCapacity(resource, capacity) };
}

/**
 * The capacity `lockResourceSlotForAdmission` would return, read without creating or locking
 * the slot, for a read that must not take SQLite's writer lock.
 */
export async function readResourceSlotForAdmission(
  query: TransactionQuery,
  resource: string
): Promise<{ capacity: number }> {
  return {
    capacity: await admissionCapacity(resource, await recordedSlotCapacity(query, resource)),
  };
}

/**
 * Lock a slot whose capacity the operator configures (a provider cap), writing the
 * current configured capacity. The upsert takes the same locks as `lockResourceSlot`.
 * Lowering the capacity never removes a holder; it only blocks new admissions.
 */
export async function lockConfiguredResourceSlot(
  query: TransactionQuery,
  resource: string,
  capacity: number
): Promise<void> {
  await query(
    `INSERT INTO remote_agent_resource_slots (resource_key, capacity) VALUES ($1, $2)
       ON CONFLICT(resource_key) DO UPDATE SET capacity = excluded.capacity`,
    [resource, capacity]
  );
}

/**
 * The SQL condition under which a `run` holder row (`holders` names the table or its alias)
 * names a live run: one that exists and is not terminal. Every reader and the cleanup take
 * the rule from here.
 *
 * The run side stays a bare column its primary key can serve, because this runs on every
 * scheduler tick against the ever-growing runs table. Postgres types the run ID as UUID, so
 * the text holder ID is cast instead; SQLite stores both as text, and has no UUID type.
 */
function liveRunHolderCondition(holders: string): string {
  const holderRunId =
    getDatabaseType() === 'postgresql'
      ? `CAST(${holders}.holder_id AS UUID)`
      : `${holders}.holder_id`;
  return `EXISTS (
    SELECT 1 FROM remote_agent_workflow_runs w
     WHERE w.id = ${holderRunId} AND w.status NOT IN (${terminalList})
  )`;
}

/**
 * Read a slot's holders, oldest first, without writing: the live ones, and the `attempt`
 * holders whose owner process is provably gone. A `run` holder whose run ended is neither.
 */
async function readSlotHolders(
  query: TransactionQuery,
  resource: string
): Promise<{ live: ResourceSlotHolder[]; goneAttempts: ResourceSlotHolder[] }> {
  const rows = await query<HolderRow>(
    `SELECT holder_kind, holder_id, owner_host, owner_pid, owner_instance
       FROM remote_agent_resource_slot_holders
      WHERE resource_key = $1
        AND (holder_kind <> 'run' OR ${liveRunHolderCondition('remote_agent_resource_slot_holders')})
      ORDER BY acquired_at, holder_id`,
    [resource]
  );
  const live: ResourceSlotHolder[] = [];
  const goneAttempts: ResourceSlotHolder[] = [];
  for (const row of rows.rows) {
    const holder = holderFromRow(resource, row);
    if (holder.kind === 'attempt' && isOwnerProvablyGone(holder.owner)) goneAttempts.push(holder);
    else live.push(holder);
  }
  return { live, goneAttempts };
}

/**
 * Release holders whose run ended or whose owner process is provably gone, then return the live
 * ones, oldest first. `readOnly` leaves the dead holders in place and only skips them.
 */
export async function liveResourceSlotHolders(
  query: TransactionQuery,
  resource: string,
  { readOnly = false }: { readOnly?: boolean } = {}
): Promise<ResourceSlotHolder[]> {
  if (readOnly) return (await readSlotHolders(query, resource)).live;
  await query(
    `DELETE FROM remote_agent_resource_slot_holders
      WHERE resource_key = $1 AND holder_kind = 'run'
        AND NOT ${liveRunHolderCondition('remote_agent_resource_slot_holders')}`,
    [resource]
  );
  const { live, goneAttempts } = await readSlotHolders(query, resource);
  for (const holder of goneAttempts) await removeResourceSlotHolder(query, resource, holder);
  return live;
}

/**
 * How many live holders a slot has, read outside any transaction: it takes no write lock
 * and releases nothing. It reads the last commit on both adapters, so a release still open
 * counts once it commits. The count may be stale by the time the caller acts, so it can only
 * tell a waiter that admitting now would certainly fail; the decision itself stays in the
 * locked transaction.
 */
export async function countLiveSlotHolders(resource: string): Promise<number> {
  const db = getDatabase();
  const read: TransactionQuery = (sql, params) => db.query(sql, params);
  return (await readSlotHolders(read, resource)).live.length;
}

interface HolderRow {
  holder_kind: string;
  holder_id: string;
  owner_host: string | null;
  owner_pid: number | null;
  owner_instance: string | null;
}

function holderFromRow(resource: string, row: HolderRow): ResourceSlotHolder {
  if (row.holder_kind === 'run') return { kind: 'run', id: row.holder_id };
  if (row.holder_kind === 'attempt') {
    return {
      kind: 'attempt',
      id: row.holder_id,
      owner: parseProcessOwner(
        { host: row.owner_host, pid: row.owner_pid, instance: row.owner_instance },
        resourceSlotHolderSource(resource, row.holder_id)
      ),
    };
  }
  throw new Error(`Resource slot holder '${row.holder_id}' has unknown kind '${row.holder_kind}'`);
}

/** Names a holder row in a `ProcessOwnerRecordError`. */
export function resourceSlotHolderSource(resource: string, holderId: string): string {
  return `resource slot '${resource}' holder '${holderId}'`;
}

export async function addResourceSlotHolder(
  query: TransactionQuery,
  resource: string,
  holder: ResourceSlotHolder
): Promise<void> {
  const owner = holder.kind === 'attempt' ? holder.owner : null;
  await query(
    `INSERT INTO remote_agent_resource_slot_holders
       (resource_key, holder_kind, holder_id, owner_host, owner_pid, owner_instance)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
    [
      resource,
      holder.kind,
      holder.id,
      owner?.host ?? null,
      owner?.pid ?? null,
      owner?.instance ?? null,
    ]
  );
}

/** Returns whether a holder row was removed. */
export async function removeResourceSlotHolder(
  query: TransactionQuery,
  resource: string,
  holder: Pick<ResourceSlotHolder, 'kind' | 'id'>
): Promise<boolean> {
  const result = await query(
    `DELETE FROM remote_agent_resource_slot_holders
      WHERE resource_key = $1 AND holder_kind = $2 AND holder_id = $3`,
    [resource, holder.kind, holder.id]
  );
  return result.rowCount > 0;
}

/**
 * Whether admitting the pending run now would certainly find its slot full, read without a
 * transaction (`ResourceStartStore.pendingRunSlotFull`). Live holders that fill the capacity
 * block every admission `resourceStartBlocker` decides, whatever else the slot holds.
 *
 * Waiting hand starts are not queued among themselves: the first check after a slot frees takes
 * it. A release counts once it commits, wherever it runs, so a check that overlaps it can find
 * the slot full and wait for its next try while a later check takes the slot.
 */
export async function pendingRunSlotFull(input: {
  resource: string;
  capacity: number;
  runId: string;
}): Promise<boolean> {
  const run = await getDatabase().query<{ status: string }>(
    'SELECT status FROM remote_agent_workflow_runs WHERE id = $1',
    [input.runId]
  );
  if (run.rows[0]?.status !== 'pending') return false;
  return (
    (await countLiveSlotHolders(input.resource)) >=
    (await admissionCapacity(input.resource, input.capacity))
  );
}

/**
 * What a run-start slot holds, read under its lock (`lockResourceSlot`) and `lockAdmission`:
 * live holders, capacity waiters, the checkouts live admitted runs hold, the items live runs
 * hold, the items with priority, and the queued start requests in queue order
 * (`queueOrderSql`). The queued rows are locked too, so a concurrent withdrawal cannot race
 * their admission.
 */
export async function resourceStartOccupancy(
  query: TransactionQuery,
  resource: string,
  capacity: number,
  options: { readOnly?: boolean } = {}
): Promise<ResourceSlotOccupancy> {
  const holders = await liveResourceSlotHolders(query, resource, options);
  const holding = new Set(holders.filter(holder => holder.kind === 'run').map(holder => holder.id));
  const live = await query<{
    id: string;
    status: WorkflowRunStatus;
    metadata: unknown;
    working_path: string | null;
    launch: unknown;
    resource_key: string | null;
    foreign_membership: boolean | number;
    holds_path: boolean | number;
  }>(
    `SELECT w.id, w.status, w.metadata, w.working_path, q.launch, q.resource_key, w.holds_path,
       EXISTS (
         SELECT 1 FROM remote_agent_resource_slot_holders h
          WHERE h.holder_kind = 'run' AND h.holder_id = CAST(w.id AS TEXT)
            AND h.resource_key <> $1
       ) AS foreign_membership
       FROM (
         SELECT *, ${activeWorkflowPathHolderCondition()} AS holds_path FROM remote_agent_workflow_runs
       ) w
       LEFT JOIN remote_agent_resource_start_requests q ON q.id = w.id AND q.status = 'admitted'
      WHERE ${liveRunCondition('w')}
        AND (q.resource_key = $1 OR w.holds_path OR EXISTS (
          SELECT 1 FROM remote_agent_resource_slot_holders h
           WHERE h.resource_key = $1 AND h.holder_kind = 'run' AND h.holder_id = CAST(w.id AS TEXT)
        ))
      ORDER BY w.started_at, w.id`,
    [resource]
  );
  const queued = await query<Record<string, unknown>>(
    `WITH RECURSIVE ${PRIORITY_ITEMS_CTE}
     SELECT r.id, r.host_id, r.resource_key, r.status, r.launch, r.item_id
       FROM remote_agent_resource_start_requests r
      WHERE r.resource_key = $1 AND r.status = 'queued'
      ORDER BY ${queueOrderSql('r')}${getDialect().rowLock()}`,
    [resource]
  );
  const isLocal = (row: (typeof live.rows)[number]) =>
    holding.has(String(row.id)) || (!row.foreign_membership && row.resource_key === resource);
  const liveRuns = live.rows.filter(isLocal).map(row => {
    if (row.resource_key !== resource)
      throw new Error(`Resource '${resource}' holder '${row.id}' has no matching admitted request`);
    return {
      id: String(row.id),
      status: row.status,
      metadata: parseJsonObject(row.metadata) ?? {},
      working_path: row.working_path,
      launch: parseLaunch(row.launch),
    };
  });
  const reusable = await query<ReusableCheckout>(
    `SELECT codebase_id AS "codebaseId", workflow_id AS branch, working_path AS "workingPath"
       FROM remote_agent_isolation_environments WHERE status = 'active' AND workflow_type = 'task'`
  );
  let unknownForeignCheckoutHolder: string | undefined;
  const foreign = live.rows
    .filter(row => !isLocal(row) && row.holds_path)
    .map(row => {
      const run = { id: String(row.id), working_path: row.working_path };
      if (row.launch === null) {
        if (row.foreign_membership && !row.working_path) {
          getLog().error({ runId: run.id }, 'db.foreign_launch_missing_checkout_unknown');
          unknownForeignCheckoutHolder ??= run.id;
        }
        return run;
      }
      try {
        return { ...run, launch: parseLaunch(row.launch) };
      } catch {
        // A known execution path still identifies the held checkout and its registered
        // aliases when a foreign launch is corrupt. Never guess without that path.
        if (row.working_path) {
          getLog().error({ runId: run.id }, 'db.foreign_launch_invalid_using_working_path');
          return run;
        }
        getLog().error({ runId: run.id }, 'db.foreign_launch_invalid_checkout_unknown');
        unknownForeignCheckoutHolder ??= run.id;
        return run;
      }
    });
  const queue: QueuedStart[] = [];
  let queueError: Error | undefined;
  for (const row of queued.rows) {
    try {
      queue.push(parseQueuedResourceStart(row, resource));
    } catch (error) {
      if (!(error instanceof z.ZodError || error instanceof SyntaxError)) throw error;
      queueError = new Error(`Invalid queued request '${String(row.id)}'`, { cause: error });
      getLog().error(
        { requestId: row.id, err: queueError },
        'db.queued_request_invalid_drain_prefix_only'
      );
      break;
    }
  }
  return {
    capacity,
    reusableCheckouts: reusable.rows,
    holders,
    waiters: capacityWaiters(liveRuns.filter(run => !holding.has(run.id))),
    queue,
    queueError,
    heldCheckouts: heldCheckouts(liveRuns, reusable.rows),
    foreignHeldCheckouts: heldCheckouts(foreign, reusable.rows),
    unknownForeignCheckoutHolder,
    heldItems: itemHolders(await liveItemRuns(query)),
    priorityItems: await readPriorityItems(query),
  };
}

function parseLaunch(value: unknown): PreparedWorkflowLaunch {
  return preparedWorkflowLaunchSchema.parse(typeof value === 'string' ? JSON.parse(value) : value);
}

const queuedResourceStartSchema = z
  .object({
    id: z.string().min(1),
    host_id: z.string().min(1),
    resource_key: z.string().min(1),
    status: z.literal('queued'),
    item_id: z.preprocess(value => (value == null ? null : String(value)), z.string().nullable()),
    launch: z.preprocess(
      value => (typeof value === 'string' ? JSON.parse(value) : value),
      preparedWorkflowLaunchSchema
    ),
  })
  .refine(row => row.id === row.launch.run.id, {
    message: 'Queued request and launch run IDs disagree',
  });

export function parseQueuedResourceStart(value: unknown, resource?: string) {
  const row = queuedResourceStartSchema.parse(value);
  if (resource !== undefined && row.resource_key !== resource)
    throw new Error(`Queued request '${row.id}' does not belong to resource '${resource}'`);
  return { id: row.id, hostId: row.host_id, launch: row.launch, itemId: row.item_id };
}

/**
 * The capacity each named resource's slot recorded and how many runs hold it now, for a
 * read that reports them. A resource with no slot row is absent. It prunes nothing: a
 * holder whose run has ended is left for the next admission and not counted here.
 */
export async function listSlotOccupancy(
  resources: readonly string[]
): Promise<ReadonlyMap<string, { capacity: number; held: number }>> {
  const slots = new Map<string, { capacity: number; held: number }>();
  if (resources.length === 0) return slots;
  const named = resources.map((_, index) => `$${String(index + 1)}`).join(', ');
  const result = await getDatabase().query<{
    resource_key: string;
    capacity: number;
    held: number | string;
  }>(
    `SELECT s.resource_key, s.capacity,
            (SELECT COUNT(*) FROM remote_agent_resource_slot_holders h
              WHERE h.resource_key = s.resource_key AND h.holder_kind = 'run'
                AND ${liveRunHolderCondition('h')}) AS held
       FROM remote_agent_resource_slots s WHERE s.resource_key IN (${named})`,
    [...resources]
  );
  for (const row of result.rows)
    slots.set(row.resource_key, { capacity: Number(row.capacity), held: Number(row.held) });
  return slots;
}
