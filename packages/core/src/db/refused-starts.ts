/**
 * Refused starts listed on their own item, or, when they name no item, a hand start by
 * itself, a message its source refused per binding and fault (`messageEntries`), and any other
 * start but a restart per binding (`newerBindingStart`): binding starts a
 * fire, a schedule, a webhook or a label made, refused with a stored reason
 * (`refusal`, see `bindingRefusalSchema`); a linked start refused at its limit, which belongs
 * to its own item rather than to the run that caused it; and a linked start refused before
 * launch, which the stop on its causing run shows too, and which is listed here naming that
 * run (`causedBy`). A refusal the stop of its causing run on its own item records
 * (`causingRunOf`, `refusalStopRun` in `item-stops.ts`) is not here while that stop can show
 * it: once a later step moved the item on, such as a sibling binding of the same end that did
 * start, or, for a failed run, once its failure ended, it is listed here naming that run; once the run is deleted the stop has nowhere to
 * show, so it is listed here with no cause. Only what that stop records is hidden, so a
 * refusal no stop holds (one written before stops showed it, or one whose stop write was
 * skipped) is listed here rather than nowhere. A refusal of a binding that cannot start
 * (`binding` on its refusal) is always listed, naming its causing run, so its kind never
 * depends on whether a sibling started. A refused restart is listed here (`restartOf`) only
 * when its run's stop does not show it: a run attention lists as a failed run, one a later
 * step moved past, or one whose failure ended.
 *
 * Whether a refused start still stops its item is decided in one place, `refusalStanding`,
 * by the runs-seen model item ends use (`item-runs-seen.ts`): the write that records a
 * refusal copies the runs on its item (`recordRefusalRunsSeen`), and the refusal stops the
 * item until work it did not see starts there. Where a refusal shows (here, or on its causing
 * run's stop) is the run-stop rule's (`refusalStopRun`, `steppedPast`), not this one's.
 */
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
import type { ItemStopped } from '@archon/workflows/schemas/run-metadata';
import type { RefusalStanding } from '@archon/workflows/schemas/start-grant';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import {
  OPERATOR_START_SOURCE_ACTOR,
  RESOURCE_START_METADATA_KEY,
  RESTART_SOURCE_ACTOR,
} from '@archon/workflows/schemas/resource-start';
import { getDatabase, getDialect } from './connection';
import { heldIntent } from './install-hold';
import { blockerOf, holdingItemEnd } from './item-ends';
import { readItemLinks } from './item-links';
import { copySeenRunsSql, runTree, unseenRuns } from './item-runs-seen';
import { isMessageKept, keptMessageReceipts } from './kept-messages';
import { liveStepOn, queuedItemStarts, storedStartCause } from './item-step';
import { causingRun, causingRunOf, refusalStopRun, steppedPast } from './item-stops';
import { liveRunCondition } from './workflow-run-reads';
import type { TransactionQuery } from './resource-slots';
import { retryingReceiptSql } from './retry-chain';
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
  /** `archon start retry` can start it again: `refusalRetryable`. */
  retryable: boolean;
}

/** A refused start's row, whatever its status is now: a withdrawn one keeps its refusal. */
const REFUSAL_SELECT = `SELECT b.receipt_id, b.binding_id, b.start_id, b.codebase_id, b.host_id, b.intent, b.refusal,
            b.updated_at, COALESCE(b.item_key, r.item_key) AS item_key,
            r.source_instance_id, r.source_actor, r.received_at
       FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id`;

/**
 * The rejected binding starts that recorded why (`refusal`), whatever their standing on their
 * item (`refusalStanding`). One an older binary wrote has no `refusal` and stays in
 * `archon trigger list` only. Oldest refusal first.
 */
const REFUSED_START_SELECT = `${REFUSAL_SELECT}
      WHERE b.preparation_status = 'rejected' AND b.refusal IS NOT NULL`;

/**
 * The refusals attention may list. A refusal a retry receipt retries is listed as that retry,
 * and a refused restart a later restart of the same run replaces is listed as that restart:
 * each takes the refusal it replaces off the causing run's stop as it is accepted
 * (`dropAnsweredRefusal`, `dropRestartRefusals`). One an operator withdrew is `complete`, no longer
 * `rejected`, so it is not here (`withdrawStartBinding`). On no item, a restart is not listed, and
 * an operator's start only while its caller is owed the answer (`answer_owed`): one refused while
 * its caller waited was told. Which refusals of another binding on no item are listed is
 * `listStoredRefusedStarts`'s (`messageEntries`, `newerBindingStart`).
 */
export const refusedStartBindingsSql = `${REFUSED_START_SELECT}
        -- A retried refusal is listed as its retry, not beside it.
        AND NOT EXISTS (${retryingReceiptSql})
        -- A refused restart is listed as the later restart of its run, not beside it. Each
        -- restart of a run writes the same source actor text.
        AND NOT (r.source_instance_id = '${RESTART_SOURCE_ACTOR}'
          AND EXISTS (SELECT 1 FROM remote_agent_start_receipts later
                       WHERE later.source_instance_id = r.source_instance_id
                         AND later.source_actor = r.source_actor
                         AND later.received_at > r.received_at))
        AND (COALESCE(b.item_key, r.item_key) IS NOT NULL
          OR r.source_instance_id NOT IN ('${RESTART_SOURCE_ACTOR}', '${OPERATOR_START_SOURCE_ACTOR}')
          OR (r.source_instance_id = '${OPERATOR_START_SOURCE_ACTOR}' AND r.answer_owed = TRUE))
      ORDER BY b.updated_at, b.binding_id`;

interface RefusedStartRow {
  receipt_id: string;
  binding_id: string;
  start_id: string | null;
  codebase_id: string | null;
  host_id: string | null;
  intent: unknown;
  item_key: string | null;
  refusal: unknown;
  updated_at: string | Date;
  source_instance_id: string;
  source_actor: unknown;
  received_at: string | Date;
}

export async function listStoredRefusedStarts(): Promise<StoredRefusedStart[]> {
  const query = databaseQuery();
  const starts: StoredRefusedStart[] = [];
  const rows = (await query<RefusedStartRow>(refusedStartBindingsSql)).rows;
  const newest = newestBindingRefusals(rows);
  const entries = await messageEntries(query, rows);
  for (const row of rows) {
    // A refusal on no item has no item to stand on, so it is listed per binding: only the
    // binding's newest refusal, and only while nothing newer started it (`newerBindingStart`).
    // Operators' starts share one binding without being starts of one thing: each stands alone.
    const messages = entries.get(row) ?? null;
    if (
      messages === null &&
      row.item_key === null &&
      row.source_instance_id !== OPERATOR_START_SOURCE_ACTOR &&
      (newest.get(bindingOf(row)) !== row || (await newerBindingStart(query, row)))
    )
      continue;
    const read = await storedRefusedStart(query, row);
    if (read === null) continue;
    const { start, causing } = read;
    // A stop on its causing run shows it while that stop is listed (a failure that has not ended,
    // or its item's newest step) and records it. A binding that cannot start (`binding`) is listed whatever the
    // item's standing: the operator fixes the file, which the stop does not name as its own entry.
    if (
      causing !== undefined &&
      causing.itemKey === start.itemKey &&
      start.refusal.binding === undefined &&
      recordsRefusal(
        (await refusalStopRun(query, causing.runId))?.stop,
        start.receiptId,
        start.bindingId
      ) &&
      !(await steppedPast(query, causing.runId))
    )
      continue;
    starts.push(messages === null ? start : messagesStart(start, messages));
  }
  return starts;
}

/**
 * `start`, the newest of `messages`, as the entry for them, without its source's own words.
 */
function messagesStart(start: StoredRefusedStart, messages: RefusedMessages): StoredRefusedStart {
  return { ...start, refusal: withoutSourceText(start.refusal), messages };
}

/**
 * Which messages are one entry, as a key, for a message its source refused on no item, naming
 * the fault (`MappingFault`): those of one source instance and binding with the same fault,
 * whatever the binding's revision. Undefined for any other refusal. One that names no fault was
 * refused by the engine (a wake it could not resolve) or stored by an older binary: only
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
    `${REFUSED_START_SELECT} AND NOT EXISTS (${retryingReceiptSql})
        AND r.source_instance_id = $1 AND b.binding_id = $2
        AND r.received_at <= (SELECT received_at FROM remote_agent_start_receipts WHERE id = $3)
      ORDER BY r.received_at`,
    [named.source_instance_id, bindingId, receiptId]
  );
  return rows.filter(row => messageEntryKey(row) === key).map(row => String(row.receipt_id));
}

/** A binding across its receipts: their source instance and its binding id. */
const bindingOf = (row: RefusedStartRow): string =>
  JSON.stringify([row.source_instance_id, row.binding_id]);

/**
 * Each binding's newest refusal on no item, by receipt time. An event its source rejected
 * (`refusalRedelivers`) is no start of its binding, so it is never the one listed: each event
 * is its own, and `messageEntries` lists it.
 */
function newestBindingRefusals(rows: readonly RefusedStartRow[]): Map<string, RefusedStartRow> {
  const newest = new Map<string, RefusedStartRow>();
  for (const row of rows) {
    if (row.item_key !== null || refusalRedelivers(storedRefusal(row.refusal))) continue;
    const held = newest.get(bindingOf(row));
    if (held === undefined || receivedAt(row) > receivedAt(held)) newest.set(bindingOf(row), row);
  }
  return newest;
}

const receivedAt = (row: RefusedStartRow): number => new Date(row.received_at).getTime();

/** A stored refusal as it reads, or undefined when it does not. */
const storedRefusal = (refusal: unknown) =>
  storedBindingRefusalSchema.safeParse(parseStoredJson(refusal)).data;

/**
 * Whether the binding of `row` (its receipt's source instance and binding id) started again
 * after it: a later receipt of the binding that was not unmatched. Refused again, that refusal
 * is the binding's newest and is listed in its place, so a binding refused on every tick shows
 * once; prepared, it got past the cause. A retry keeps its receipt's source instance, so it is
 * such a start too. One that was withdrawn still counts: it brings no earlier refusal back. An
 * event its source rejected (`refusalRedelivers`) is not: each event is its own
 * (`messageEntries`), so it answers no earlier start, and the binding's refusal stays listed.
 */
async function newerBindingStart(query: TransactionQuery, row: RefusedStartRow): Promise<boolean> {
  const later = await query<{ refusal: unknown }>(
    `SELECT lb.refusal FROM remote_agent_start_receipt_bindings lb
       JOIN remote_agent_start_receipts lr ON lr.id = lb.receipt_id
      WHERE lr.source_instance_id = $1 AND lb.binding_id = $2
        AND lb.preparation_status <> 'unmatched'
        AND lr.received_at > (SELECT received_at FROM remote_agent_start_receipts WHERE id = $3)`,
    [row.source_instance_id, row.binding_id, row.receipt_id]
  );
  return later.rows.some(({ refusal }) => !refusalRedelivers(storedRefusal(refusal)));
}

/**
 * Whether `stop` records the refusal of binding `bindingId` on receipt `receiptId`: a refused
 * start of it, or its limit. A limit an older binary recorded names no receipt, only its binding.
 */
function recordsRefusal(
  stop: ItemStopped | undefined,
  receiptId: string,
  bindingId: string
): boolean {
  if (stop === undefined) return false;
  const { limit, refused = [] } = stop;
  return (
    refused.some(entry => entry.receiptId === receiptId && entry.bindingId === bindingId) ||
    (limit !== undefined &&
      limit.bindingId === bindingId &&
      (limit.receiptId === undefined || limit.receiptId === receiptId))
  );
}

/**
 * The refusal of binding `bindingId` on receipt `receiptId` as `listStoredRefusedStarts` reads
 * it, wherever it shows, whether or not it was retried, on an item or none; null when it is no
 * stored refusal.
 */
export async function readStoredRefusedStart(
  receiptId: string,
  bindingId: string
): Promise<StoredRefusedStart | null> {
  const query = databaseQuery();
  const [row] = (
    await query<RefusedStartRow>(
      `${REFUSED_START_SELECT} AND b.receipt_id = $1 AND b.binding_id = $2`,
      [receiptId, bindingId]
    )
  ).rows;
  return row === undefined ? null : ((await storedRefusedStart(query, row))?.start ?? null);
}

function databaseQuery(): TransactionQuery {
  const db = getDatabase();
  return (sql, params) => db.query(sql, params);
}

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
    return null;
  }
  const causedBy = await causingRunOf(query, {
    receiptId: String(row.receipt_id),
    bindingId: row.binding_id,
    atLimit: refusal.data.reason === 'start_limit',
  });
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

/** The runs refusal `$2`/`$3` saw, in `remote_agent_refused_start_runs`. */
const REFUSAL_SAW = {
  table: 'remote_agent_refused_start_runs',
  of: 'k.receipt_id = $2 AND k.binding_id = $3',
} as const;

/**
 * Record, in the transaction that writes the refusal of binding `bindingId` on receipt
 * `receiptId`, the runs on the items with its key and every run below them, and mark the copy
 * made. The refusal may come before its item row exists, or before its project is resolved,
 * so it copies the runs of every item with its key: run ids are unique, so another project's
 * runs never match one on this item. A binding row with no refusal, or no item key, records
 * nothing.
 */
export async function recordRefusalRunsSeen(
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
  const itemKey = keyed.rows[0]?.item_key ?? null;
  if (itemKey === null) return;
  await query(
    copySeenRunsSql(
      'remote_agent_refused_start_runs',
      runTree('SELECT id FROM remote_agent_items WHERE key = $3')
    ),
    [receiptId, bindingId, itemKey]
  );
  await query(
    'UPDATE remote_agent_start_receipt_bindings SET runs_seen_recorded = TRUE WHERE receipt_id = $1 AND binding_id = $2',
    [receiptId, bindingId]
  );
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
 * Whether the refusal of binding `bindingId` on receipt `receiptId` still stops item
 * `itemId`: the one decision every reader of a refused start takes from here. Reads only
 * through `query`, so a caller's transaction can ask it. In order:
 * - a step on the item the refusal did not see, or a run it saw resumed since: `moved_on`. A
 *   step started by the same cause is no answer to this refusal and does not count, nor does
 *   anything below it: the same receipt (another binding of one event), or, for a start an
 *   engine event caused, a receipt of that event (`causingRun`: a sibling binding of the run
 *   end, run failure or settled asks that caused it, which the engine writes as one receipt
 *   per trigger file under the same source actor and delivery). A later failure of the same
 *   run is a delivery of its own, so its starts are new work;
 * - a live run or a queued start of its own `workflow`, observing ones included, or anything
 *   on the item that is active or waiting, as an end is refused on (`blockerOf`), or an item it
 *   depends on that is open or has a live step (`dependencyHold`): `held`;
 * - an end that holds on the item and reads: `ended`. An unreadable end closes nothing;
 * - otherwise `outstanding`.
 *
 * A refusal an older binary wrote recorded no runs (`runs_seen_recorded` is null), so for it
 * alone "a step it did not see" is the rule that binary listed it by: a step started on the
 * item after its row was last written. New refusals never read a clock.
 */
export async function refusalStanding(
  query: TransactionQuery,
  start: { receiptId: string; bindingId: string; itemId: string; workflow: string | null }
): Promise<RefusalStanding> {
  const { receiptId, bindingId, itemId, workflow } = start;
  const refused = await query<{
    runs_seen_recorded: unknown;
    source_actor: string | null;
    delivery_id: string | null;
  }>(
    `SELECT b.runs_seen_recorded, r.source_actor, r.delivery_id
       FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
      WHERE b.receipt_id = $1 AND b.binding_id = $2`,
    [receiptId, bindingId]
  );
  const row = refused.rows[0];
  const engineEvent = causingRun(row?.source_actor) === undefined ? null : row?.source_actor;
  const receiptOf = getDialect().jsonText('s.metadata', `${RESOURCE_START_METADATA_KEY}.receiptId`);
  const sameCause = `NOT EXISTS (SELECT 1 FROM remote_agent_start_receipts sibling
                          WHERE CAST(sibling.id AS TEXT) = ${receiptOf}
                            AND (sibling.id = $2
                              OR (sibling.source_actor = $4 AND sibling.delivery_id = $5)))`;
  const recorded = (row?.runs_seen_recorded ?? null) !== null;
  // $3 names the binding: in the snapshot's key, or the older binary's row and its time.
  const unseen = await query<{ id: string }>(
    recorded
      ? `${unseenRuns(REFUSAL_SAW, runTree('$1', { steps: sameCause }))} LIMIT 1`
      : `${runTree('$1', {
          steps: `${sameCause} AND s.started_at > (SELECT b.updated_at
                     FROM remote_agent_start_receipt_bindings b
                    WHERE b.receipt_id = $2 AND b.binding_id = $3)`,
        })} SELECT CAST(t.id AS TEXT) AS id FROM tree t LIMIT 1`,
    [itemId, receiptId, bindingId, engineEvent ?? null, row?.delivery_id ?? null]
  );
  const opened = unseen.rows[0];
  if (opened !== undefined) return { state: 'moved_on', runId: opened.id };
  if (workflow !== null) {
    const run = await query<{ id: string; status: string }>(
      `SELECT CAST(r.id AS TEXT) AS id, r.status FROM remote_agent_workflow_runs r
        WHERE r.item_id = $1 AND r.workflow_name = $2 AND ${liveRunCondition('r')}
        ORDER BY r.started_at LIMIT 1`,
      [itemId, workflow]
    );
    const live = run.rows[0];
    if (live !== undefined)
      return {
        state: 'held',
        blocker: { kind: 'same_workflow_run', runId: live.id, status: live.status },
      };
    const queued = (await queuedItemStarts(query, itemId)).find(
      queuedStart => queuedStart.workflow === workflow
    );
    if (queued !== undefined)
      return {
        state: 'held',
        blocker: { kind: 'same_workflow_queued', requestId: queued.requestId },
      };
  }
  const blocker = await blockerOf(query, itemId);
  if (blocker !== null) return { state: 'held', blocker };
  const dependency = await dependencyHold(query, itemId);
  if (dependency !== null)
    return { state: 'held', blocker: { kind: 'depends_on', item: dependency } };
  const end = await holdingItemEnd(query, itemId);
  // An end that does not read closes nothing, as for a run's stop (`readOwnClose`).
  if (end !== null && !('type' in end)) return { state: 'ended', endId: end.id };
  return { state: 'outstanding' };
}

/**
 * The first item `itemId` depends on that still holds it, or null: the one rule for "an item it
 * depends on holds this item", read by `refusalStanding` and by the stop list for every other
 * stop that is no failure (`listStoppedItemRuns` in `listed-stops.ts`). A dependency holds while
 * it is open (`waitsOn`), and while it has a live step (`liveStepOn`) whatever its state: that
 * run's end can start this item's next step (a linked start), and the merge it records mid-run,
 * as a landing run does, closes the wait before that start exists.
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
