/**
 * The refused starts attention lists by themselves (`listStoredRefusedStarts`), and whether one
 * still stops its item (`refusalStanding`). Each is a binding's start refused with a stored reason
 * (`refusal`, see `bindingRefusalSchema`). On an item it is listed there. On no item it stands
 * alone, except that messages one rule refused for one fault are one entry (`messageEntries`).
 *
 * A refused start later work replaced is not here: `replaced-starts.ts` owns that rule, and the
 * write that recorded the work closed the refusal. Whether one shows on a listed stop or as its own
 * entry is not decided here: attention's reader holds both lists (`foldRefusedStartsOntoStops`).
 *
 * Whether a refused start still stands on its item is decided in one place, `refusalStanding`: the
 * write that records a refusal copies the runs on its item and the ends it saw
 * (`recordRefusalFacts`), and the refusal stands, whatever else goes on there, until it is retried,
 * withdrawn or replaced, or an operator ends the item after it.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { createHash } from 'node:crypto';
import {
  storedBindingRefusalSchema,
  type BindingRefusal,
  type RefusalCause,
  type RefusedMessages,
  refusalRedelivers,
  refusalRetryable,
  withoutSourceText,
} from '@archon/workflows/schemas/binding-refusal';
import { readDependsOn, waitsOn } from '@archon/workflows/item-depends-on';
import { ENGINE_RECORD_SURFACE } from '@archon/workflows/schemas/record-surface';
import type { RefusalStanding } from '@archon/workflows/schemas/start-grant';
import type { ItemEnd } from '@archon/workflows/schemas/item-end';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import {
  OPERATOR_START_SOURCE_ACTOR,
  RESTART_SOURCE_ACTOR,
} from '@archon/workflows/schemas/resource-start';
import { getDatabase, getDialect } from './connection';
import { heldIntent } from './install-hold';
import { blockerOf, holdingItemEnd } from './item-ends';
import { standingStep } from './item-failures';
import { readItemLinks } from './item-links';
import { copySeenRunsSql, runTree } from './item-runs-seen';
import { isMessageKept, keptMessageReceipts } from './kept-messages';
import { liveStepOn, queuedItemStarts, stepRun, storedStartCause } from './item-step';
import { causingRunOf } from './item-stops';
import { liveRunCondition } from './workflow-run-reads';
import type { TransactionQuery } from './resource-slots';
import {
  answeredBy,
  byOlderRule,
  closeRefusalsReplacedByStart,
  OPEN_REFUSAL,
  REFUSAL_COLUMNS,
  REFUSAL_SELECT,
  type RefusedStartRow,
  replacedByStart,
  standsAlone,
  steppedSince,
  storedRefusal,
} from './replaced-starts';
import { startBindingsFrom } from './start-bindings-sql';
import { workOrderStore } from './work-order-store';
import { parseStoredJson } from './stored-intent';
import { toIsoTimestamp } from './timestamps';
import { getLog } from './workflow-run-shared';

/** A refused start no run caused, as stored; `store-adapter` places it in its project. */
export interface StoredRefusedStart {
  startId: string | null;
  receiptId: string;
  bindingId: string;
  /** The project recorded with the start, or null. */
  codebaseId: string | null;
  hostId: string | null;
  workflow: string | null;
  cwd: string | null;
  /** The item the start names, or null for a binding start that maps none. */
  itemKey: string | null;
  refusal: BindingRefusal;
  refusedAt: string;
  /** Set on the newest of the messages its binding refused for one fault, which it stands for. */
  messages: RefusedMessages | null;
  /**
   * The run whose end, failure or settled asks caused the start, or null; null for a restart,
   * which names its run in `restartOf`.
   */
  causedBy: RefusalCause | null;
  /**
   * The codebase of that causing run, or null. `store-adapter` places the start by its
   * `codebaseId` or `cwd`, or by this when they give none: an older binary stored no intent for a hand-off
   * refusal, and a run-caused start is in its causing run's project by construction.
   */
  causeCodebaseId: string | null;
  /** The run the start restarts, when `archon workflow restart` recorded it, or null. */
  restartOf: string | null;
  /** A timer made it, so its rule's next start replaces it (`replacedByStart`). */
  timer: boolean;
  /** No later work replaces it (`standsAlone`). */
  standsAlone: boolean;
  /** `archon start retry` can start it again: `refusalRetryable`. */
  retryable: boolean;
}

/**
 * The refusals attention may list. A refusal a retry receipt retries is listed as that retry, and
 * takes the refusal off the causing run's stop as it is accepted (`dropAnsweredRefusal`). One that
 * was withdrawn, or that later work replaced, is `complete`, no longer `rejected`, so it is not
 * here. On no item, a restart is not listed, and an operator's start only while its caller is owed
 * the answer (`answer_owed`): one refused while its caller waited was told. With `itemKey`, only
 * those naming it.
 */
export const refusedStartBindingsSql = (
  params: unknown[],
  itemKey?: string
): string => `SELECT ${REFUSAL_COLUMNS}
       ${startBindingsFrom(params, itemKey)} ${OPEN_REFUSAL}
        AND (COALESCE(b.item_key, r.item_key) IS NOT NULL
          OR r.source_instance_id NOT IN ('${RESTART_SOURCE_ACTOR}', '${OPERATOR_START_SOURCE_ACTOR}')
          OR (r.source_instance_id = '${OPERATOR_START_SOURCE_ACTOR}' AND r.answer_owed = TRUE))
      ORDER BY b.updated_at, b.binding_id`;

export async function listStoredRefusedStarts(itemKey?: string): Promise<StoredRefusedStart[]> {
  const query = databaseQuery();
  const starts: StoredRefusedStart[] = [];
  const params: unknown[] = [];
  const { rows } = await query<RefusedStartRow>(refusedStartBindingsSql(params, itemKey), params);
  const entries = await messageEntries(query, rows);
  // A message its source refused on no item shows only as its entry.
  const shown = rows.filter(
    row =>
      row.item_key !== null || entries.has(row) || !refusalRedelivers(storedRefusal(row.refusal))
  );
  for (const row of shown) {
    if (await replacedByStart(query, row)) continue;
    const read = await storedRefusedStart(query, row);
    if (read === null || (await hidWithMergedStop(query, row, read.causing))) continue;
    const messages = entries.get(row);
    starts.push(messages === undefined ? read.start : messagesStart(read.start, messages));
  }
  return starts;
}

/**
 * Whether the older rule hid refused start `row` (`byOlderRule`) with the stop that records it: its
 * item stands at the run that caused it, or that run failed, and the item's merge hides that stop.
 * Only the listing asks, so an update does not list years of old ones; nothing stores it.
 */
async function hidWithMergedStop(
  query: TransactionQuery,
  row: RefusedStartRow,
  causing: { runId: string; itemKey: string | null } | undefined
): Promise<boolean> {
  if (!byOlderRule(row) || causing === undefined || causing.itemKey !== row.item_key) return false;
  const { rows } = await query(
    `SELECT 1 FROM remote_agent_workflow_runs r
       JOIN remote_agent_item_merges m ON m.item_id = r.item_id
      WHERE r.id = $1 AND ${stepRun('r')}
        AND (r.status = 'failed' OR ${standingStep('r.item_id')} = CAST(r.id AS TEXT))`,
    [causing.runId]
  );
  return rows.length > 0;
}

/**
 * `start`, the newest of `messages`, as the entry for them, without its source's own words.
 */
function messagesStart(start: StoredRefusedStart, messages: RefusedMessages): StoredRefusedStart {
  return { ...start, refusal: withoutSourceText(start.refusal), messages };
}

/**
 * Which messages are one entry, as a key, for a message refused on no item before its start was
 * recorded, naming the fault (`MappingFault`): those of one source instance and binding with the
 * same fault, whatever the binding's revision. Undefined for any other refusal. One that names no fault was
 * refused for a wake the engine could not resolve or stored by an older binary: only
 * `archon trigger list` shows it.
 */
function messageEntryKey(row: RefusedStartRow): string | undefined {
  const refusal = storedRefusal(row.refusal);
  if (row.item_key !== null || !refusalRedelivers(refusal) || refusal?.fault === undefined)
    return undefined;
  return createHash('sha256')
    .update(JSON.stringify([row.source_instance_id, row.binding_id, refusal.fault]))
    .digest('hex');
}

/**
 * The refused messages of `rows` as attention lists them (`messageEntryKey`): the newest row of
 * each entry with the entry. A refusal that was retried is not among `rows`, so a message sent
 * again counts once, and it came when its first receipt did.
 */
async function messageEntries(
  query: TransactionQuery,
  rows: readonly RefusedStartRow[]
): Promise<Map<RefusedStartRow, RefusedMessages>> {
  const held = new Map<string, RefusedStartRow[]>();
  for (const row of rows) {
    const key = messageEntryKey(row);
    if (key === undefined) continue;
    const entry = held.get(key);
    if (entry === undefined) held.set(key, [row]);
    else entry.push(row);
  }
  const entries = new Map<RefusedStartRow, RefusedMessages>();
  if (held.size === 0) return entries;
  const { rows: resent } = await query<{
    id: string;
    first_id: string;
    first_received_at: string | Date;
  }>(resentMessagesSql);
  const firstOf = new Map(resent.map(row => [String(row.id), row]));
  const kept = await keptMessageReceipts(query);
  for (const [key, messages] of held) {
    const came = messages.map(row =>
      new Date(firstOf.get(String(row.receipt_id))?.first_received_at ?? row.received_at).getTime()
    );
    const newest = messages.reduce((a, b) => (isNewer(b, a) ? b : a));
    entries.set(newest, {
      key,
      source: newest.source_instance_id,
      count: messages.length,
      kept: messages.filter(({ receipt_id }) =>
        kept.has(String(firstOf.get(String(receipt_id))?.first_id ?? receipt_id))
      ).length,
      firstReceivedAt: new Date(came.reduce((a, b) => Math.min(a, b))).toISOString(),
      lastReceivedAt: new Date(came.reduce((a, b) => Math.max(a, b))).toISOString(),
    });
  }
  return entries;
}

/** Whether `a` was received after `b`; of two received at once, the one with the higher id. */
const isNewer = (a: RefusedStartRow, b: RefusedStartRow): boolean =>
  receivedAt(a) === receivedAt(b)
    ? String(a.receipt_id) > String(b.receipt_id)
    : receivedAt(a) > receivedAt(b);

/** The first receipt of each refused start that is itself a retry, and when it was received. */
const resentMessagesSql = `WITH RECURSIVE chain(id, at_id, received_at, earlier) AS (
      SELECT r.id, r.id, r.received_at, r.retries_receipt_id
        FROM remote_agent_start_receipt_bindings b
        JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
       WHERE b.preparation_status = 'rejected' AND b.refusal IS NOT NULL
         AND r.retries_receipt_id IS NOT NULL
      UNION
      SELECT chain.id, e.id, e.received_at, e.retries_receipt_id
        FROM chain JOIN remote_agent_start_receipts e ON e.id = chain.earlier)
    SELECT id, at_id AS first_id, received_at AS first_received_at FROM chain WHERE earlier IS NULL`;

/** See `IStartWithdrawalStore.refusedMessagesUpTo`. */
export async function refusedMessagesUpTo({
  receiptId,
  bindingId,
}: {
  receiptId: string;
  bindingId: string;
}): Promise<string[] | null> {
  const query = databaseQuery();
  // A message sent again or withdrawn since still names its fault.
  const [named] = (
    await query<RefusedStartRow>(
      `${REFUSAL_SELECT} WHERE b.receipt_id = $1 AND b.binding_id = $2`,
      [receiptId, bindingId]
    )
  ).rows;
  const key = named && messageEntryKey(named);
  if (key === undefined) return null;
  const { rows } = await query<RefusedStartRow>(
    `${REFUSAL_SELECT} WHERE ${OPEN_REFUSAL}
        AND r.source_instance_id = $1 AND b.binding_id = $2
        AND r.received_at <= (SELECT received_at FROM remote_agent_start_receipts WHERE id = $3)
      ORDER BY r.received_at`,
    [named.source_instance_id, bindingId, receiptId]
  );
  return rows.filter(row => messageEntryKey(row) === key).map(row => String(row.receipt_id));
}

const receivedAt = (row: RefusedStartRow): number => new Date(row.received_at).getTime();

/**
 * The refusal of binding `bindingId` on receipt `receiptId` as `listStoredRefusedStarts` reads
 * it, wherever it shows, whether or not it was retried or replaced, on an item or none; null when
 * it is no stored refusal, or was withdrawn.
 */
export async function readStoredRefusedStart(
  receiptId: string,
  bindingId: string
): Promise<StoredRefusedStart | null> {
  const query = databaseQuery();
  const [row] = (
    await query<RefusedStartRow>(
      `${REFUSAL_SELECT} WHERE b.receipt_id = $1 AND b.binding_id = $2 AND b.refusal IS NOT NULL
          AND (b.preparation_status = 'rejected' OR b.replaced_at IS NOT NULL)`,
      [receiptId, bindingId]
    )
  ).rows;
  return row === undefined ? null : ((await storedRefusedStart(query, row))?.start ?? null);
}

function databaseQuery(): TransactionQuery {
  const db = getDatabase();
  return (sql, params) => db.query(sql, params);
}

/** The run refused start `row` belongs to (`causingRunOf`), or undefined. */
export const runCausing = (
  query: TransactionQuery,
  row: RefusedStartRow
): ReturnType<typeof causingRunOf> =>
  causingRunOf(query, {
    receiptId: String(row.receipt_id),
    bindingId: row.binding_id,
    atLimit: storedRefusal(row.refusal)?.reason === 'start_limit',
  });

/** A refused start's row as stored, with the run that caused it; null when its refusal does not read. */
async function storedRefusedStart(
  query: TransactionQuery,
  row: RefusedStartRow
): Promise<{
  start: StoredRefusedStart;
  causing: { runId: string; itemKey: string | null } | undefined;
} | null> {
  const refusal = storedBindingRefusalSchema.safeParse(parseStoredJson(row.refusal));
  if (!refusal.success) {
    getLog().warn(
      { receiptId: row.receipt_id, bindingId: row.binding_id },
      'refused_start.refusal_unreadable'
    );
    tellOperator(
      `A refused start could not be read and is left out: receipt ${String(row.receipt_id)}, binding ${String(row.binding_id)}.`
    );
    return null;
  }
  const causedBy = await runCausing(query, row);
  const intent = heldIntent(row.intent);
  const cause = storedStartCause({
    id: String(row.receipt_id),
    sourceInstanceId: row.source_instance_id,
    sourceActor: row.source_actor,
  });
  const restartOf = cause?.kind === 'restart' ? cause.runId : null;
  return {
    start: {
      startId: row.start_id,
      receiptId: String(row.receipt_id),
      bindingId: row.binding_id,
      codebaseId: row.codebase_id,
      hostId: row.host_id,
      workflow: intent?.workflow ?? null,
      cwd: intent?.cwd ?? null,
      itemKey: row.item_key,
      refusal: refusal.data,
      refusedAt: toIsoTimestamp(row.updated_at),
      messages: null,
      causedBy:
        causedBy === undefined || restartOf !== null
          ? null
          : { runId: causedBy.runId, workflow: causedBy.workflow },
      causeCodebaseId: causedBy?.codebaseId ?? null,
      restartOf,
      timer: cause?.kind === 'timer',
      standsAlone: standsAlone(row),
      retryable: refusalRetryable({
        intent: row.intent,
        refusal: refusal.data,
        messageKept:
          refusalRedelivers(refusal.data) && (await isMessageKept(query, String(row.receipt_id))),
      }),
    },
    causing: causedBy,
  };
}

/**
 * Record, in the transaction that writes the refusal of binding `bindingId` on receipt `receiptId`,
 * the runs on the items with its key, those that observe them included, every run below them, and
 * the newest end of those items (`item_ends_seen`) and when it was refused (`refused_at`, which
 * closing the refusal leaves), and mark the copy made. The refusal may come
 * before its item row exists, or before its project is resolved, so it copies the runs of every
 * item with its key: run ids are unique, so another project's runs never match one on this item.
 * One on no item saw none, and the mark says only that this binary's rules for it apply
 * (`replaced-starts.ts`). Then close it when a later start of the same thing was recorded already
 * (`closeRefusalsReplacedByStart`). A binding row with no refusal records nothing.
 */
export async function recordRefusalFacts(
  query: TransactionQuery,
  { receiptId, bindingId }: { receiptId: string; bindingId: string }
): Promise<void> {
  const keyed = await query<{ item_key: string | null }>(
    `SELECT COALESCE(b.item_key, r.item_key) AS item_key
       FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
      WHERE b.receipt_id = $1 AND b.binding_id = $2 AND b.refusal IS NOT NULL`,
    [receiptId, bindingId]
  );
  const [row] = keyed.rows;
  if (row === undefined) return;
  if (row.item_key !== null)
    await query(
      copySeenRunsSql(
        'remote_agent_refused_start_runs',
        runTree('SELECT id FROM remote_agent_items WHERE key = $3', { observers: true })
      ),
      [receiptId, bindingId, row.item_key]
    );
  await query(
    `UPDATE remote_agent_start_receipt_bindings
        SET runs_seen_recorded = TRUE,
            refused_at = ${getDialect().now()},
            item_ends_seen = (SELECT COALESCE(MAX(e.seq), 0) FROM remote_agent_item_ends e
                                JOIN remote_agent_items i ON i.id = e.item_id WHERE i.key = $3)
      WHERE receipt_id = $1 AND binding_id = $2`,
    [receiptId, bindingId, row.item_key]
  );
  await closeRefusalsReplacedByStart(query, receiptId);
}

/**
 * Whether the refusal of binding `bindingId` on receipt `receiptId` names item `itemId`'s key.
 * The ids come from a run's recorded stop, so they are compared as text: an id that names no
 * receipt is no refusal on the item, not a failed read.
 */
export async function refusedOnItem(
  query: TransactionQuery,
  { receiptId, bindingId, itemId }: { receiptId: string; bindingId: string; itemId: string }
): Promise<boolean> {
  const found = await query(
    `SELECT 1 FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
       JOIN remote_agent_items i ON CAST(i.id AS TEXT) = $3
        AND i.key = COALESCE(b.item_key, r.item_key)
      WHERE CAST(b.receipt_id AS TEXT) = $1 AND b.binding_id = $2`,
    [receiptId, bindingId, itemId]
  );
  return found.rows.length > 0;
}

/**
 * Where the refusal of binding `bindingId` on receipt `receiptId` stands on item `itemId`: the one
 * decision every reader of a refused start takes from here. Reads only through `query`, so a
 * caller's transaction can ask it. In order:
 * - later work replaced it, which its row records: `replaced`;
 * - a run that answers it (`answeredBy`), for which no end was stored: `moved_on`;
 * - a queued start of its own workflow, which is about to stand in for it: `held`. Nothing holds a
 *   start that stands alone, since nothing replaces it;
 * - an end an operator recorded after it, while nothing on the item is active or waiting: `ended`.
 *   An end a workflow's outcome records, or one from before the refusal, decides nothing about the
 *   missing step;
 * - otherwise `outstanding`, whatever else goes on there.
 *
 * One an older binary recorded is read by that binary's rule (`standingByOlderRule`).
 */
export async function refusalStanding(
  query: TransactionQuery,
  { receiptId, bindingId, itemId }: { receiptId: string; bindingId: string; itemId: string }
): Promise<RefusalStanding> {
  const [row] = (
    await query<RefusedStartRow>(
      `${REFUSAL_SELECT} WHERE b.receipt_id = $1 AND b.binding_id = $2`,
      [receiptId, bindingId]
    )
  ).rows;
  if (row === undefined)
    throw new Error(`No start of binding '${bindingId}' is recorded on receipt '${receiptId}'`);
  if (row.replaced_at !== null && row.replaced_by !== null)
    return { state: 'replaced', by: row.replaced_by };
  const by = await answeredBy(query, row, itemId);
  if (by !== null) return { state: 'moved_on', runId: by };
  if (byOlderRule(row)) return standingByOlderRule(query, row, itemId);

  const queued = standsAlone(row) ? undefined : await queuedOfItsWorkflow(query, row, itemId);
  if (queued !== undefined) return queued;
  const blocker = await blockerOf(query, itemId);
  if (blocker !== null) return { state: 'outstanding', withdrawable: true };
  const itemEnd = await readableEnd(query, itemId);
  if (
    itemEnd !== null &&
    itemEnd.via !== ENGINE_RECORD_SURFACE &&
    (await recordedAfter(query, itemEnd.id, Number(row.item_ends_seen)))
  )
    return { state: 'ended', endId: itemEnd.id };
  return {
    state: 'outstanding',
    withdrawable: itemEnd !== null || (await wentPast(query, row, itemId)),
  };
}

/**
 * The standing on item `itemId` of a refused start an older binary recorded (`byOlderRule`) that no
 * later work answered: held by a live run or a queued start of its own workflow, by anything on the
 * item that is active or waiting (`blockerOf`), or by an item it depends on (`dependencyHold`), and
 * ended by any end that holds.
 */
async function standingByOlderRule(
  query: TransactionQuery,
  row: RefusedStartRow,
  itemId: string
): Promise<RefusalStanding> {
  const run = await query<{ id: string; status: string }>(
    `SELECT CAST(r.id AS TEXT) AS id, r.status FROM remote_agent_workflow_runs r
      WHERE r.item_id = $1 AND r.workflow_name = $2 AND ${liveRunCondition('r')}
      ORDER BY r.started_at LIMIT 1`,
    [itemId, heldIntent(row.intent)?.workflow ?? null]
  );
  const live = run.rows[0];
  if (live !== undefined)
    return {
      state: 'held',
      blocker: { kind: 'same_workflow_run', runId: live.id, status: live.status },
    };
  const queued = await queuedOfItsWorkflow(query, row, itemId);
  if (queued !== undefined) return queued;
  const blocker = await blockerOf(query, itemId);
  if (blocker !== null) return { state: 'held', blocker };
  const dependency = await dependencyHold(query, itemId);
  if (dependency !== null)
    return { state: 'held', blocker: { kind: 'depends_on', item: dependency } };
  const itemEnd = await readableEnd(query, itemId);
  if (itemEnd !== null) return { state: 'ended', endId: itemEnd.id };
  return { state: 'outstanding', withdrawable: await wentPast(query, row, itemId) };
}

/** Refused start `row` as held by a queued start of its workflow on item `itemId`, if there is one. */
async function queuedOfItsWorkflow(
  query: TransactionQuery,
  row: RefusedStartRow,
  itemId: string
): Promise<Extract<RefusalStanding, { state: 'held' }> | undefined> {
  const workflow = heldIntent(row.intent)?.workflow;
  if (workflow === undefined) return undefined;
  const queued = (await queuedItemStarts(query, itemId)).find(start => start.workflow === workflow);
  return (
    queued && {
      state: 'held',
      blocker: { kind: 'same_workflow_queued', requestId: queued.requestId },
    }
  );
}

/** The end that holds on item `itemId`, or null; one that does not read closes nothing (`readOwnClose`). */
async function readableEnd(query: TransactionQuery, itemId: string): Promise<ItemEnd | null> {
  const end = await holdingItemEnd(query, itemId);
  return end === null || 'type' in end ? null : end;
}

/** Whether end `endId` was recorded after the one numbered `seq`. */
const recordedAfter = async (
  query: TransactionQuery,
  endId: string,
  seq: number
): Promise<boolean> =>
  (await query('SELECT 1 FROM remote_agent_item_ends WHERE id = $1 AND seq > $2', [endId, seq]))
    .rows.length > 0;

/**
 * Whether item `itemId` went on past refused start `row`: a step it did not see is there, or the
 * item merged. Dropping the start then leaves no item still with nothing that shows it.
 */
const wentPast = async (
  query: TransactionQuery,
  row: RefusedStartRow,
  itemId: string
): Promise<boolean> =>
  (await steppedSince(query, row, itemId)) ||
  (await query('SELECT 1 FROM remote_agent_item_merges WHERE item_id = $1', [itemId])).rows.length >
    0;

/**
 * The first item `itemId` depends on that still holds it, or null: the one rule for "an item it
 * depends on holds this item", read by the stop list for every stop that is no failure
 * (`listStoppedItemRuns` in `listed-stops.ts`). A dependency holds while it is open (`waitsOn`),
 * and while it has a live step (`liveStepOn`) whatever its state: that run's end can start this
 * item's next step (a linked start), and the merge it records mid-run, as a landing run does,
 * closes the wait before that start exists.
 */
export async function dependencyHold(
  query: TransactionQuery,
  itemId: string
): Promise<WorkflowItem | null> {
  const dependencies = await readDependsOn(
    workOrderStore(query),
    itemId,
    await readItemLinks(query, itemId, { active: true })
  );
  const [open] = waitsOn(dependencies);
  if (open !== undefined) return open;
  for (const { item } of dependencies)
    if ((await query(`SELECT 1 AS live WHERE ${liveStepOn('$1')}`, [item.id])).rows.length > 0)
      return item;
  return null;
}
