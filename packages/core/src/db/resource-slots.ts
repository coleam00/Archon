import { z } from 'zod';
import { liveRunCondition, occupyingRunsSql } from './workflow-run-reads';
import { readReusableCheckouts } from './reusable-checkouts';
import { holdsCheckout } from '@archon/workflows/checkout-rule';
import {
  admissionCapacity,
  capacityWaiters,
  recordedResourceCapacity,
  heldCheckouts,
  type ResourceSlotOccupancy,
  type QueuedStart,
} from '@archon/workflows/resource-start-store';
import {
  preparedWorkflowLaunchSchema,
  type PreparedWorkflowLaunch,
} from '@archon/workflows/schemas/resource-start';
import type { RunLimit } from '@archon/workflows/schemas/run-limit';
import { itemHolders, type ItemRunRow } from '@archon/workflows/item-hold';
import type { ReusableCheckout } from '@archon/workflows/checkout-keys';
import {
  liveUsageLimits,
  NO_STORED_CREDENTIALS,
  type NodeFailureReader,
  type UsageLimits,
} from '@archon/workflows/provider-usage-limits';
import { readCredentialChoices } from '../credentials/selection';
import { runEventsSql } from './run-events-sql';
import { PRIORITY_ITEMS_CTE, queueOrderSql, readPriorityItems } from './item-priorities';
import { readHoldCover, type HoldCover } from './holds';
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
 *   (`releasePausedRunSlot`). A run released for an unreadable source keeps it. A run hold
 *   (`setRunHold`) keeps a terminal run's holder live until the hold is withdrawn.
 * - `attempt`: one provider attempt, released by its owner when the provider stream
 *   has closed, or here when its owner process is provably gone (`@archon/paths/process-owner`).
 */
import {
  TERMINAL_WORKFLOW_STATUSES,
  type WorkflowRunStatus,
} from '@archon/workflows/schemas/workflow-run';
import {
  checkedAdmissionConfig,
  loadAdmissionConfig,
  type AdmissionConfig,
} from '../config/concurrency-config';
import { getDatabase, getDatabaseType, getDialect } from './connection';
import { forgetAdvisoryXactLock, takeAdvisoryXactLock } from './adapters/transaction-notes';
import { normalizeMetadata } from './workflow-run-normalization';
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

/** The advisory lock `lockAdmission` takes on PostgreSQL. */
export const ADMISSION_LOCK_KEY = 1797;

/**
 * Serialize admission decisions for the rest of the transaction. Different resource rows
 * can reserve the same checkout, and starts of one workflow on one item can name different
 * resources, so one lock covers every slot. A claim decided by the install hold alone takes
 * it shared (`shareAdmissionWithoutLimit`). On SQLite every transaction already holds the
 * database's write lock from BEGIN.
 *
 * Every admission of every machine waits behind this lock, so it is held for as few round
 * trips as the decision needs. The install-wide facts are read once per transaction
 * (`readAdmissionFacts`), and each slot adds only its own rows (`resourceStartOccupancy`). The
 * concurrency config is read before the lock and only checked under it
 * (`checkedAdmissionConfig`), and nothing else runs while it is held but this transaction's own
 * statements: no file read, no second pooled connection. A transaction that already holds it
 * sends nothing (`takeAdvisoryXactLock`).
 */
export async function lockAdmission(query: TransactionQuery): Promise<void> {
  if (getDatabaseType() === 'postgresql')
    await takeAdvisoryXactLock(query, ADMISSION_LOCK_KEY, 'exclusive');
}

/**
 * On PostgreSQL, take the admission lock shared and keep it when no run limit is set once it is
 * held (true), for a claim no rule but holds can keep out (`decideClaim`). `config` is read before
 * the lock; a limit written while the claim waited still decides the claim, as the config is
 * checked once the lock is granted (`checkedAdmissionConfig`). When a limit is set, or its config
 * cannot be read, false tells the caller to take `lockAdmission` and decide again, after rolling
 * back to the savepoint taken before the shared lock, which releases it: advisory locks do not
 * upgrade, and exclusive after shared deadlocks with another holder doing the same. A config
 * error is then reported by the run-limit step, after the hold. On SQLite, false: the write lock
 * from BEGIN already orders everything.
 */
export async function shareAdmissionWithoutLimit(
  query: TransactionQuery,
  config: AdmissionConfig
): Promise<boolean> {
  if (getDatabaseType() !== 'postgresql' || !noRunLimit(config)) return false;
  await query('SAVEPOINT admission_shared');
  await takeAdvisoryXactLock(query, ADMISSION_LOCK_KEY, 'shared');
  if (noRunLimit(await checkedAdmissionConfig(config))) return true;
  await query('ROLLBACK TO SAVEPOINT admission_shared');
  forgetAdvisoryXactLock(query, ADMISSION_LOCK_KEY);
  return false;
}

/** Whether `config` sets no run limit; one that cannot be read counts as set. */
function noRunLimit(config: AdmissionConfig): boolean {
  try {
    return config.runLimit() === undefined;
  } catch {
    return false;
  }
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
 * The run trees that count against the run limit, as their roots' ids, oldest first. A tree is
 * a top-level run and its `workflow:` sub-runs. It counts from its root's admission until every
 * run in it is terminal, whatever its runs are doing (pending, running, paused, resumed), so
 * nothing inside the tree can free or lose its place. The one non-terminal run that does not
 * make its tree count is a pending root nothing admitted: a queued or skipped bound start, or
 * a hand start before its claim. A sub-run is admitted when it is created (`createWorkflowRun`
 * decides the run limit for its parent), so a pending sub-run only ever stands in a tree that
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

/**
 * The run limit (`concurrency.runs`) in `config`, how many run trees count against it
 * (`countedTrees`) and the oldest one's root. Null when no limit is set. The trees are read
 * under `lockAdmission` by every admission point.
 */
export async function readRunLimit(
  query: TransactionQuery,
  config: AdmissionConfig
): Promise<(RunLimit & { oldest: string | undefined }) | null> {
  const limit = config.runLimit();
  if (limit === undefined) return null;
  const trees = await countedTrees(query);
  return { limit, live: trees.length, oldest: trees[0] };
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
  // The upsert always writes, so it takes SQLite's writer lock and PostgreSQL's row lock, and
  // returns the row in the same round trip.
  const slot = await query<{ capacity: number | string }>(
    `INSERT INTO remote_agent_resource_slots (resource_key, capacity) VALUES ($1, $2)
       ON CONFLICT(resource_key) DO UPDATE SET capacity = ${
         declaredCapacity === undefined
           ? 'remote_agent_resource_slots.capacity'
           : 'excluded.capacity'
       }
     RETURNING capacity`,
    [resource, recordedResourceCapacity(undefined, declaredCapacity)]
  );
  return { capacity: slotCapacity(slot.rows[0]?.capacity) };
}

/** The slot's recorded capacity, or the default for a slot not created yet. */
async function recordedSlotCapacity(query: TransactionQuery, resource: string): Promise<number> {
  const slot = await query<{ capacity: number | string }>(
    'SELECT capacity FROM remote_agent_resource_slots WHERE resource_key = $1',
    [resource]
  );
  return slotCapacity(slot.rows[0]?.capacity);
}

function slotCapacity(stored: number | string | undefined): number {
  return recordedResourceCapacity(stored === undefined ? undefined : Number(stored), undefined);
}

/**
 * The capacity admission uses now (`admissionCapacity`): the install config's number for the
 * resource wins over `recorded`.
 */
export function configuredAdmissionCapacity(
  config: AdmissionConfig,
  resource: string,
  recorded: number
): number {
  return admissionCapacity(config.resourceCapacities().get(resource), recorded).limit;
}

/**
 * The capacity a hand start is checked against: `configuredAdmissionCapacity` of the number it
 * declares, else of the one its slot `recorded`. A hand start never records its own number.
 */
export function handStartCapacity(
  config: AdmissionConfig,
  start: { resource: string; capacity?: number },
  recorded: number
): number {
  const capacity = recordedResourceCapacity(recorded, start.capacity);
  return configuredAdmissionCapacity(config, start.resource, capacity);
}

/** `lockResourceSlot`, returning the capacity admission uses now (`configuredAdmissionCapacity`). */
export async function lockResourceSlotForAdmission(
  query: TransactionQuery,
  config: AdmissionConfig,
  resource: string,
  declaredCapacity?: number
): Promise<{ capacity: number }> {
  const { capacity } = await lockResourceSlot(query, resource, declaredCapacity);
  return { capacity: configuredAdmissionCapacity(config, resource, capacity) };
}

/**
 * The capacity `lockResourceSlotForAdmission` would return, read without creating or locking
 * the slot, for a read that must not take SQLite's writer lock.
 */
export async function readResourceSlotForAdmission(
  query: TransactionQuery,
  config: AdmissionConfig,
  resource: string
): Promise<{ capacity: number }> {
  return {
    capacity: configuredAdmissionCapacity(
      config,
      resource,
      await recordedSlotCapacity(query, resource)
    ),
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
 * names a live run: one that exists and is not terminal, or one a run hold keeps (the run
 * ended without its host process trees confirmed gone). Every reader and the cleanup take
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
  return `(EXISTS (
    SELECT 1 FROM remote_agent_workflow_runs w
     WHERE w.id = ${holderRunId} AND w.status NOT IN (${terminalList})
  ) OR EXISTS (SELECT 1 FROM remote_agent_run_holds rh WHERE rh.run_id = ${holderRunId}))`;
}

/**
 * Read a slot's holders, oldest first, without writing: the live ones, the `attempt` holders
 * whose owner process is provably gone, and whether a `run` holder's run ended.
 */
async function readSlotHolders(
  query: TransactionQuery,
  resource: string
): Promise<{ live: ResourceSlotHolder[]; goneAttempts: ResourceSlotHolder[]; endedRuns: boolean }> {
  const rows = await query<HolderRow & { live: boolean | number }>(
    `SELECT holder_kind, holder_id, owner_host, owner_pid, owner_instance,
       CASE WHEN holder_kind = 'run' THEN ${liveRunHolderCondition('h')} ELSE TRUE END AS live
       FROM remote_agent_resource_slot_holders h
      WHERE resource_key = $1
      ORDER BY acquired_at, holder_id`,
    [resource]
  );
  const live: ResourceSlotHolder[] = [];
  const goneAttempts: ResourceSlotHolder[] = [];
  let endedRuns = false;
  for (const row of rows.rows) {
    if (!row.live) {
      endedRuns = true;
      continue;
    }
    const holder = holderFromRow(resource, row);
    if (holder.kind === 'attempt' && isOwnerProvablyGone(holder.owner)) goneAttempts.push(holder);
    else live.push(holder);
  }
  return { live, goneAttempts, endedRuns };
}

/**
 * Return a slot's live holders, oldest first, releasing the holders whose run ended or whose
 * owner process is provably gone. `readOnly` leaves the dead holders in place and only skips
 * them.
 */
export async function liveResourceSlotHolders(
  query: TransactionQuery,
  resource: string,
  { readOnly = false }: { readOnly?: boolean } = {}
): Promise<ResourceSlotHolder[]> {
  const { live, goneAttempts, endedRuns } = await readSlotHolders(query, resource);
  if (readOnly) return live;
  if (endedRuns)
    await query(
      `DELETE FROM remote_agent_resource_slot_holders
        WHERE resource_key = $1 AND holder_kind = 'run'
          AND NOT ${liveRunHolderCondition('remote_agent_resource_slot_holders')}`,
      [resource]
    );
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
 * block every admission `decideStart` decides, whatever else the slot holds.
 *
 * Waiting hand starts are not queued among themselves: the first check after a slot frees takes
 * it. A release counts once it commits, wherever it runs, so a check that overlaps it can find
 * the slot full and wait for its next try while a later check takes the slot.
 */
export async function pendingRunSlotFull(input: {
  resource: string;
  capacity?: number;
  runId: string;
}): Promise<boolean> {
  const query: TransactionQuery = (sql, params) => getDatabase().query(sql, params);
  const run = await query<{ status: string }>(
    'SELECT status FROM remote_agent_workflow_runs WHERE id = $1',
    [input.runId]
  );
  if (run.rows[0]?.status !== 'pending') return false;
  const recorded = await recordedSlotCapacity(query, input.resource);
  return (
    (await countLiveSlotHolders(input.resource)) >=
    handStartCapacity(await loadAdmissionConfig(), input, recorded)
  );
}

/** The `node_failed` rows of runs, read in `query` (`NodeFailureReader`). */
export function nodeFailureReader(query: TransactionQuery): NodeFailureReader {
  return async ids => {
    const params: unknown[] = [];
    const rows = await query<{ workflow_run_id: string; step_name: string | null; data: unknown }>(
      runEventsSql('workflow_run_id, step_name, data', params, ids, ['node_failed']),
      params
    );
    const byRun = new Map<string, { step_name: string | null; data: Record<string, unknown> }[]>();
    for (const row of rows.rows) {
      const runId = String(row.workflow_run_id);
      const failures = byRun.get(runId) ?? [];
      failures.push({ step_name: row.step_name, data: eventData(runId, row.data) });
      byRun.set(runId, failures);
    }
    return byRun;
  };
}

const eventDataSchema = z.record(z.string(), z.unknown());

function eventData(runId: string, value: unknown): Record<string, unknown> {
  try {
    return eventDataSchema.parse(typeof value === 'string' ? JSON.parse(value) : value);
  } catch {
    getLog().warn({ runId }, 'db.usage_limit_failure_data_unreadable');
    return {};
  }
}

/** A live run as admission reads it (`liveAdmissionRunsSql`). */
interface LiveAdmissionRun {
  id: string;
  status: WorkflowRunStatus;
  /**
   * A terminal run a run hold keeps: it still occupies its slots and checkout, and holds
   * neither its item nor a place under the run limit.
   */
  held: boolean;
  workflow_name: string;
  item_id: string | null;
  parent_run_id: string | null;
  codebase_id: string | null;
  working_path: string | null;
  /** Read for a paused run only: capacity and usage-limit waits are the readers. */
  metadata: Record<string, unknown>;
  /** The resource and stored launch of its admitted start request; null without one. */
  resource_key: string | null;
  launch: unknown;
  /** The resources it holds a slot on. */
  slots: ReadonlySet<string>;
}

/**
 * Every live run, then every ended run a run hold keeps (`held`), oldest first
 * (`occupyingRunsSql`), with its admitted start request and one row per slot it holds.
 * Exported so the plan tests can explain it.
 */
export function liveAdmissionRunsSql(): string {
  return occupyingRunsSql(
    'w',
    (held, from) =>
      `SELECT w.id AS id, w.status, ${held} AS held, w.workflow_name, w.item_id, w.parent_run_id,
       w.codebase_id, w.working_path, CASE WHEN w.status = 'paused' THEN w.metadata END AS metadata,
       q.resource_key, q.launch, h.resource_key AS slot, w.started_at AS started_at
       FROM ${from}
       LEFT JOIN remote_agent_resource_start_requests q ON q.id = w.id AND q.status = 'admitted'
       LEFT JOIN remote_agent_resource_slot_holders h
         ON h.holder_kind = 'run' AND h.holder_id = CAST(w.id AS TEXT)`,
    'started_at, id'
  );
}

async function readLiveAdmissionRuns(query: TransactionQuery): Promise<LiveAdmissionRun[]> {
  const rows = await query<
    Omit<LiveAdmissionRun, 'metadata' | 'slots' | 'held'> & {
      metadata: unknown;
      slot: string | null;
      held: boolean | number;
    }
  >(liveAdmissionRunsSql());
  const runs = new Map<string, LiveAdmissionRun & { slots: Set<string> }>();
  for (const row of rows.rows) {
    const id = String(row.id);
    let run = runs.get(id);
    if (run === undefined) {
      run = {
        id,
        status: row.status,
        held: Boolean(row.held),
        workflow_name: row.workflow_name,
        item_id: row.item_id === null ? null : String(row.item_id),
        parent_run_id: row.parent_run_id === null ? null : String(row.parent_run_id),
        codebase_id: row.codebase_id === null ? null : String(row.codebase_id),
        working_path: row.working_path,
        metadata: normalizeMetadata(row.metadata, { workflowRunId: id }),
        resource_key: row.resource_key,
        launch: row.launch,
        slots: new Set(),
      };
      runs.set(id, run);
    }
    if (row.slot !== null) run.slots.add(row.slot);
  }
  return [...runs.values()];
}

/**
 * The install-wide facts every slot of one admission decides with, read once per transaction:
 * under `lockAdmission` by an admission, or in a read-only snapshot by a report. They are the
 * concurrency config, the active worktrees a start
 * can name by branch, the items with priority, the live runs and the slots they hold, the items
 * they hold (`itemHolders`), the holds, and the live usage limits. A start a hold keeps is out
 * of its slot's queue (`resourceStartOccupancy`).
 */
export interface AdmissionFacts {
  /** Checked under the lock (`checkedAdmissionConfig`). */
  config: AdmissionConfig;
  reusableCheckouts: readonly ReusableCheckout[];
  /** Every item with priority, its own or through an item it is `part_of` (`hasPriority`). */
  priorityItems: ReadonlySet<string>;
  live: readonly LiveAdmissionRun[];
  heldItems: ReadonlyMap<string, string>;
  holds: HoldCover;
  usageLimits: UsageLimits;
}

/** `config` is read before the transaction takes `lockAdmission` (`loadAdmissionConfig`). */
export async function readAdmissionFacts(
  query: TransactionQuery,
  config: AdmissionConfig
): Promise<AdmissionFacts> {
  const live = await readLiveAdmissionRuns(query);
  const itemRuns: ItemRunRow[] = live.flatMap(run =>
    run.item_id !== null && run.parent_run_id === null
      ? [{ ...run, item_id: run.item_id, admitted: run.resource_key !== null }]
      : []
  );
  const paused = live.filter(run => run.status === 'paused');
  return {
    config: await checkedAdmissionConfig(config),
    reusableCheckouts: await readReusableCheckouts(query),
    priorityItems: await readPriorityItems(query),
    live,
    heldItems: itemHolders(itemRuns),
    holds: await readHoldCover(query),
    // An event whose data does not read names no provider, as the attention queue reads it.
    // Only a usage limit asks which credential a project spends, and only a paused run has one.
    usageLimits: await liveUsageLimits(
      paused,
      Date.now(),
      nodeFailureReader(query),
      paused.length === 0 ? NO_STORED_CREDENTIALS : await readCredentialChoices(query)
    ),
  };
}

/**
 * What a run-start slot holds, read under its lock (`lockResourceSlot`) beside the
 * transaction's `facts`: live holders, capacity waiters, the checkouts live admitted runs
 * hold, and the queued start requests in queue order (`queueOrderSql`). The queued rows are
 * locked too, so a concurrent withdrawal cannot race their admission; `readOnly` locks none, for
 * a report read in a read-only transaction. The checkouts of `sharers` are left out: the start
 * works beside those runs.
 */
export async function resourceStartOccupancy(
  query: TransactionQuery,
  facts: AdmissionFacts,
  resource: string,
  capacity: number,
  options: { readOnly?: boolean; sharers?: ReadonlySet<string> } = {}
): Promise<ResourceSlotOccupancy> {
  const holders = await liveResourceSlotHolders(query, resource, options);
  const holding = new Set(holders.filter(holder => holder.kind === 'run').map(holder => holder.id));
  const queued = await query<Record<string, unknown>>(
    `WITH RECURSIVE ${PRIORITY_ITEMS_CTE}
     SELECT r.id, r.host_id, r.resource_key, r.status, r.launch, r.item_id
       FROM remote_agent_resource_start_requests r
      WHERE r.resource_key = $1 AND r.status = 'queued'
      ORDER BY ${queueOrderSql('r')}${options.readOnly ? '' : getDialect().rowLock()}`,
    [resource]
  );
  const foreignMember = (run: LiveAdmissionRun): boolean =>
    [...run.slots].some(slot => slot !== resource);
  const isLocal = (run: LiveAdmissionRun) =>
    holding.has(run.id) || (!foreignMember(run) && run.resource_key === resource);
  const liveRuns = facts.live.filter(isLocal).map(run => {
    if (run.resource_key !== resource)
      throw new Error(`Resource '${resource}' holder '${run.id}' has no matching admitted request`);
    return { ...run, launch: parseLaunch(run.launch) };
  });
  const reusable = facts.reusableCheckouts;
  let unknownForeignCheckoutHolder: string | undefined;
  const foreign = facts.live
    .filter(
      run =>
        !isLocal(run) &&
        holdsCheckout({
          status: run.status,
          admitted: run.resource_key !== null || foreignMember(run),
          held: run.held,
        })
    )
    .map(row => {
      const run = { id: row.id, working_path: row.working_path };
      if (row.launch === null) {
        if (foreignMember(row) && !row.working_path) {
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
  const keepsOut = (run: { id: string }): boolean => !options.sharers?.has(run.id);
  // A queued start a hold keeps is out of the queue while it does: it is neither admitted nor
  // ahead of a start no hold keeps, so a held project does not stall another on the resource.
  const queue: QueuedStart[] = [];
  let queueError: Error | undefined;
  for (const row of queued.rows) {
    try {
      const start = parseQueuedResourceStart(row, resource);
      const holds = await facts.holds.keeping({
        codebaseId: start.launch.run.codebase_id,
        itemId: start.itemId,
      });
      if (holds.length === 0) queue.push(start);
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
    reusableCheckouts: reusable,
    holders,
    waiters: capacityWaiters(liveRuns.filter(run => !holding.has(run.id))),
    queue,
    queueError,
    heldCheckouts: heldCheckouts(liveRuns.filter(keepsOut), reusable),
    foreignHeldCheckouts: heldCheckouts(foreign.filter(keepsOut), reusable),
    unknownForeignCheckoutHolder,
    heldItems: facts.heldItems,
    priorityItems: facts.priorityItems,
    usageLimits: facts.usageLimits,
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
