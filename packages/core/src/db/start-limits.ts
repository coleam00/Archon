/**
 * A binding's start limit on an item, in the SQL store: what admission counts and records
 * (`countStartLimits`), what the item read reports (`readItemStartLimits`), and where the
 * limit last reset. The arithmetic is `@archon/workflows/start-limit`'s, for both.
 *
 *
 * The write that completes a run on an item with a start limit or a grant records the
 * reset in event order, not by time: under the admission lock, so no admission interleaves,
 * it records the highest request `queue_position` so far and the item's limit requests
 * still queued. Starts after the reset are the requests above that position and those that
 * were still waiting, which run after it. Whole-second timestamps could not tell a start
 * from a reset in the same second. The record is kept apart from the run row, so run
 * cleanup cannot undo a reset. An item with neither a limit nor a grant has nothing to
 * reset: every limited start on it comes after.
 */
import { z } from 'zod';
import type { ItemStartLimits } from '@archon/workflows/resource-start-store';
import type {
  ResourceStartBindingIntent,
  StartLimit,
} from '@archon/workflows/schemas/resource-start';
import { EXECUTION_OWNER_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { TERMINAL_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import {
  startLimitRefusal,
  startLimitStanding,
  storedStartLimitSchema,
  type StartLimitReset,
  type StartLimitRow,
} from '@archon/workflows/start-limit';
import { getDatabase, getDialect } from './connection';
import { recordRefusedStartStop } from './item-stops';
import { blockerOf, holdingItemEnd } from './item-ends';
import { blockerSubject } from '@archon/workflows/schemas/item-end';
import { storedBindingRefusal } from '@archon/workflows/schemas/binding-refusal';
import { lockAdmission, type TransactionQuery as Query } from './resource-slots';
import { toIsoTimestamp } from './timestamps';

/** A JSON column reads as text on SQLite and as a value on PostgreSQL. */
function parseStoredJson(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

/** What a binding start's request records for its start limit; see `@archon/workflows/start-limit`. */
export interface StartLimitColumns {
  startLimit: string | null;
  grantsLimit: string | null;
  grantedBy: string | null;
}

/**
 * A binding's start limit, the limit it grants and who granted it by a retry, from their own
 * columns. Newer binaries may add keys to the stored limit, so unknown keys are stripped, not
 * refused.
 */
export function storedLimitFields(
  startLimit: unknown,
  grantsLimit: unknown,
  grantedBy: unknown
): Pick<ResourceStartBindingIntent, 'limit' | 'grants' | 'grantedBy'> {
  return {
    ...(startLimit == null
      ? {}
      : { limit: storedStartLimitSchema.parse(parseStoredJson(startLimit)) }),
    ...(typeof grantsLimit === 'string' ? { grants: grantsLimit } : {}),
    ...(typeof grantedBy === 'string' ? { grantedBy } : {}),
  };
}

/**
 * The `start_limit`, `grants_limit` and `granted_by` column values of a binding start, which
 * every write of a binding row stores together and `storedLimitFields` reads back.
 */
export function limitColumns(
  intent: Pick<ResourceStartBindingIntent, 'limit' | 'grants' | 'grantedBy'> | undefined
): [string | null, string | null, string | null] {
  return [
    intent?.limit ? JSON.stringify(intent.limit) : null,
    intent?.grants ?? null,
    intent?.grantedBy ?? null,
  ];
}

const LIMIT_ROWS = '(start_limit IS NOT NULL OR grants_limit IS NOT NULL)';

/** Record the completion of run `runId` as a reset, inside the transaction that completes it. */
export async function recordStartLimitReset(query: Query, runId: string): Promise<void> {
  const run = (
    await query<{ item_id: string | null; workflow_name: string; completed_at: unknown }>(
      'SELECT item_id, workflow_name, completed_at FROM remote_agent_workflow_runs WHERE id = $1',
      [runId]
    )
  ).rows[0];
  if (!run?.item_id || run.completed_at == null) return;
  const limited = await query(
    `SELECT 1 FROM remote_agent_resource_start_requests WHERE item_id = $1 AND ${LIMIT_ROWS} LIMIT 1`,
    [run.item_id]
  );
  if (limited.rows.length === 0) return;
  // Taken only here, after the run row, and no admission updates an existing run row, so
  // this cannot deadlock with admission.
  await lockAdmission(query);
  const last = await query<{ position: number | string | null }>(
    'SELECT MAX(queue_position) AS position FROM remote_agent_resource_start_requests'
  );
  const queued = await query<{ id: string }>(
    `SELECT id FROM remote_agent_resource_start_requests
      WHERE item_id = $1 AND status = 'queued' AND ${LIMIT_ROWS}`,
    [run.item_id]
  );
  await query(
    `INSERT INTO remote_agent_start_limit_resets
       (item_id, workflow_name, reset_at, after_position, queued_ids)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      run.item_id,
      run.workflow_name,
      run.completed_at,
      Number(last.rows[0]?.position ?? 0),
      JSON.stringify(queued.rows.map(row => String(row.id))),
    ]
  );
}

const queuedIdsSchema = z.array(z.string());

/** The latest reset of `workflow` on the item, or null when it never reset there. */
export async function lastStartLimitReset(
  query: Query,
  itemId: string,
  workflow: string | undefined
): Promise<StartLimitReset | null> {
  if (workflow === undefined) return null;
  const row = (
    await query<{
      reset_at: string | Date;
      after_position: number | string;
      queued_ids: unknown;
    }>(
      `SELECT reset_at, after_position, queued_ids FROM remote_agent_start_limit_resets
        WHERE item_id = $1 AND workflow_name = $2 ORDER BY id DESC LIMIT 1`,
      [itemId, workflow]
    )
  ).rows[0];
  if (row === undefined) return null;
  const ids = parseStoredJson(row.queued_ids);
  return {
    at: toIsoTimestamp(row.reset_at),
    afterPosition: Number(row.after_position),
    queuedIds: queuedIdsSchema.parse(ids),
  };
}

interface StartLimitRequestRow {
  id: string;
  queue_position: number | string;
  status: StartLimitRow['status'];
  ended_unstarted: boolean | number;
  start_limit: unknown;
  grants_limit: unknown;
  granted_by: unknown;
}

/**
 * The item's limit requests. A binding start's run is written at admission with no execution
 * owner, and the claim records one in the update that makes it running, so a terminal run
 * without one ended while still pending: its start never ran (`endedUnstarted`). A request
 * whose run row is gone keeps counting.
 */
const startLimitRowsSql =
  (): string => `SELECT q.id, q.queue_position, q.status, q.start_limit, q.grants_limit, q.granted_by,
       CASE WHEN q.status = 'admitted' AND w.status IN (${TERMINAL_WORKFLOW_STATUSES.map(status => `'${status}'`).join(', ')})
             AND ${getDialect().jsonText('w.metadata', EXECUTION_OWNER_METADATA_KEY)} IS NULL
            THEN 1 ELSE 0 END AS ended_unstarted
       FROM remote_agent_resource_start_requests q
       LEFT JOIN remote_agent_workflow_runs w ON w.id = q.id
      WHERE q.item_id = $1 AND (q.start_limit IS NOT NULL OR q.grants_limit IS NOT NULL)
      ORDER BY q.queue_position`;

function startLimitRow(row: StartLimitRequestRow): StartLimitRow {
  return {
    id: String(row.id),
    // PostgreSQL returns a BIGSERIAL as a string.
    position: Number(row.queue_position),
    status: row.status,
    endedUnstarted: Number(row.ended_unstarted) === 1,
    counted:
      row.start_limit == null
        ? null
        : storedStartLimitSchema.parse(parseStoredJson(row.start_limit)),
    grant: typeof row.grants_limit === 'string' ? row.grants_limit : null,
    grantedBy: typeof row.granted_by === 'string' ? row.granted_by : null,
  };
}

/**
 * Count a binding start against its start limit on the item, inside the admitting
 * transaction after `lockAdmission`, so two starts cannot both take the last one. Returns
 * what the start's request records, or why it is refused. A limited start on no item is
 * refused: the count is per item, and letting it through would start it without a limit.
 * A grant on no item raises nothing. A start an operator granted (`grantedBy`, by
 * `archon trigger retry --grant`) raises the limit it counts under by the one start it makes,
 * so it is admitted at the limit and counts as one more granted and one more used, while its
 * refused start still waits for it (`grantUnanswered`); a grant its binding declares (`grants`)
 * never lifts that binding's own cap. A start refused at its limit may stop its item
 * (`recordRefusedStartStop`). `start` names the receipt, the binding, the start's stored
 * intent and, for a granted start, the other starts on its item waiting for preparation
 * (`waitingOnItem`). A refusal carries what the binding row stores as its `refusal`.
 */
export async function countStartLimits(
  query: Query,
  item: { id: string; key: string } | null,
  start: GrantedStart & { persisted: ResourceStartBindingIntent }
): Promise<StartLimitColumns | { refused: string; refusal: string }> {
  const { limit, grants, grantedBy } = start.persisted;
  const grantsLimit = item === null ? null : (grants ?? null);
  if (limit === undefined) return { startLimit: null, grantsLimit, grantedBy: null };
  if (item === null)
    return {
      refused: `Start limit '${limit.name}' counts starts per item, and this start names no item.`,
      refusal: storedBindingRefusal('start_limit'),
    };
  const unanswered = grantedBy === undefined ? null : await grantUnanswered(query, item, start);
  if (unanswered !== null)
    return {
      refused: `${unanswered}; the grant is spent and nothing was granted. A refused start is granted once.`,
      refusal: storedBindingRefusal('item_not_stopped'),
    };
  const rows = (await query<StartLimitRequestRow>(startLimitRowsSql(), [item.id])).rows.map(
    startLimitRow
  );
  const standing = startLimitStanding(
    limit,
    rows,
    await lastStartLimitReset(query, item.id, limit.resetOn)
  );
  if (standing.left === 0 && grantedBy === undefined) {
    const { name, starts, granted, used } = standing;
    const { bindingId, persisted } = start;
    const stop = {
      name,
      starts,
      granted,
      used,
      bindingId,
      workflow: persisted.launch.workflowName,
    };
    await recordRefusedStartStop(query, start.receiptId, {
      limit: { ...stop, receiptId: start.receiptId },
    });
    return {
      refused: startLimitRefusal(standing, item.key, {
        receipt: start.receiptId,
        binding: bindingId,
      }),
      refusal: storedBindingRefusal('start_limit', { limit: stop }),
    };
  }
  return { startLimit: JSON.stringify(limit), grantsLimit, grantedBy: grantedBy ?? null };
}

/** A start as admission judges its grant: its receipt and binding, and what waits beside it. */
type GrantedStart = { receiptId: string; bindingId: string; waitingOnItem?: readonly StartKey[] };
type StartKey = { receiptId: string; bindingId: string };

/**
 * Why an operator's grant no longer answers the refused start it was given for, or null while
 * it does. The grant is the granted retry's own binding row (`granted_by`), written once per
 * refused start by the retry's once-key; admission reads it here and spends it, in the
 * admitting transaction, by current facts only:
 * - another receipt of the refused start's `retries` chain already started it;
 * - an end holds on the item (`holdingItemEnd`);
 * - work on the item is active or waiting, as an end is refused on (`blockerOf`);
 * - another start on the item, in its project, still waits for preparation. Which starts are
 *   in its project is read before the transaction (`waitingOnItem`, from `listItemStarts`):
 *   a start's project is resolved from its checkout, and SQLite runs no other query inside a
 *   transaction. Here each of them is read again, so one prepared since reads as the work it
 *   became.
 */
async function grantUnanswered(
  query: Query,
  item: { id: string; key: string },
  start: GrantedStart
): Promise<string | null> {
  const started = await chainStarted(query, start);
  if (started !== null) return `Its refused start already started, as receipt ${started}`;
  const end = await holdingItemEnd(query, item.id);
  if (end !== null && !('type' in end)) return `Item '${item.key}' is ended ('${end.reason}')`;
  const blocker = await blockerOf(query, item.id);
  if (blocker !== null) return blockerSubject(item.key, blocker);
  for (const other of start.waitingOnItem ?? []) {
    const waiting = await query(
      `SELECT 1 FROM remote_agent_start_receipt_bindings
        WHERE receipt_id = $1 AND binding_id = $2 AND preparation_status IN ('pending', 'preparing', 'failed')`,
      [other.receiptId, other.bindingId]
    );
    if (waiting.rows.length > 0)
      return `The start of receipt ${other.receiptId} (binding ${other.bindingId}) on item ${item.key} waits for preparation`;
  }
  return null;
}

/**
 * Another receipt of `start`'s `retries` chain, from its first refusal down, whose binding
 * completed preparation: the refused start already started by another retry. Null when none did.
 */
async function chainStarted(query: Query, start: StartKey): Promise<string | null> {
  const found = await query<{ receipt_id: string }>(
    `WITH RECURSIVE up(id, retries) AS (
        SELECT id, retries_receipt_id FROM remote_agent_start_receipts WHERE id = $1
        UNION ALL
        SELECT r.id, r.retries_receipt_id FROM remote_agent_start_receipts r JOIN up ON r.id = up.retries
      ), down(id) AS (
        SELECT id FROM up WHERE retries IS NULL
        UNION ALL
        SELECT r.id FROM remote_agent_start_receipts r JOIN down ON r.retries_receipt_id = down.id
      )
      SELECT CAST(b.receipt_id AS TEXT) AS receipt_id
        FROM down JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = down.id
       WHERE b.binding_id = $2 AND b.preparation_status = 'complete' AND b.receipt_id <> $1
       LIMIT 1`,
    [start.receiptId, start.bindingId]
  );
  return found.rows[0] === undefined ? null : String(found.rows[0].receipt_id);
}

/** See `IResourceStartStore.readItemStartLimits`. Each limit stands by its latest recorded spec. */
export async function readItemStartLimits(itemId: string): Promise<ItemStartLimits> {
  const db = getDatabase();
  const query: Query = (sql, params) => db.query(sql, params);
  const found = (await query<StartLimitRequestRow>(startLimitRowsSql(), [itemId])).rows;
  const rows = found.map(startLimitRow);
  const countedUnder: Record<string, string> = {};
  const specs = new Map<string, StartLimit>();
  found.forEach((request, index) => {
    const counted = rows[index]?.counted;
    if (!counted) return;
    countedUnder[request.id] = counted.name;
    // Queue order, so the latest spec of a name wins.
    specs.set(counted.name, counted);
  });
  const limits: ItemStartLimits['limits'] = [];
  for (const spec of specs.values())
    limits.push(
      startLimitStanding(spec, rows, await lastStartLimitReset(query, itemId, spec.resetOn))
    );
  return { limits, countedUnder };
}
