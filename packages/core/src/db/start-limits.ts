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
import type { StoppedLimit } from '@archon/workflows/schemas/run-metadata';
import { z } from 'zod';
import type { ItemStartLimits } from '@archon/workflows/resource-start-store';
import { refusalStandingText } from '@archon/workflows/schemas/start-grant';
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
import { refusalStanding } from './refused-starts';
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
}

/**
 * A binding's start limit and the limit it grants, from their own columns. Newer binaries
 * may add keys to the stored limit, so unknown keys are stripped, not refused.
 */
export function storedLimitFields(
  startLimit: unknown,
  grantsLimit: unknown
): Pick<ResourceStartBindingIntent, 'limit' | 'grants'> {
  return {
    ...(startLimit == null
      ? {}
      : { limit: storedStartLimitSchema.parse(parseStoredJson(startLimit)) }),
    ...(typeof grantsLimit === 'string' ? { grants: grantsLimit } : {}),
  };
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
  // Taken while holding the completed run's row, and the completion locks the item's failed runs
  // after it. A resume locks its failed run's row before this lock. Both take the item's turn
  // (`takeItemTurn`) first, so one waits for the other whole and they do not deadlock.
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
  operator_grant: string | null;
}

/**
 * The item's limit requests. A binding start's run is written at admission with no execution
 * owner, and the claim records one in the update that makes it running, so a terminal run
 * without one ended while still pending: its start never ran (`endedUnstarted`). A request
 * whose run row is gone keeps counting.
 */
const startLimitRowsSql =
  (): string => `SELECT q.id, q.queue_position, q.status, q.start_limit, q.grants_limit,
       g.limit_name AS operator_grant,
       CASE WHEN q.status = 'admitted' AND w.status IN (${TERMINAL_WORKFLOW_STATUSES.map(status => `'${status}'`).join(', ')})
             AND ${getDialect().jsonText('w.metadata', EXECUTION_OWNER_METADATA_KEY)} IS NULL
            THEN 1 ELSE 0 END AS ended_unstarted
       FROM remote_agent_resource_start_requests q
       LEFT JOIN remote_agent_workflow_runs w ON w.id = q.id
       LEFT JOIN remote_agent_start_grants g ON g.request_id = q.id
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
    grants: [row.grants_limit, row.operator_grant].filter(
      (name): name is string => typeof name === 'string'
    ),
  };
}

/**
 * Count a binding start against its start limit on the item, inside the admitting
 * transaction after `lockAdmission`, so two starts cannot both take the last one. Returns
 * what the start's request records, or why it is refused. A limited start on no item is
 * refused: the count is per item, and letting it through would start it without a limit.
 * A grant on no item raises nothing. A start refused at its limit may stop its item
 * (`recordRefusedStartStop`). `start` names the receipt, the binding, the request admission
 * writes and the refused start's stored intent.
 *
 * At a used-up limit, an operator's grant of this start (`archon start retry --grant`, in
 * `remote_agent_start_grants`) lets it through once, while the refusal it retries still stops
 * the item (`refusalStanding`): the grant is marked used by request `start.requestId` here, in
 * the transaction that writes the request, and the count reads it as granted. One whose refusal
 * no longer stands is refused at the limit and stays unused. With room left, no grant is read.
 */
export async function countStartLimits(
  query: Query,
  item: { id: string; key: string } | null,
  limit: StartLimit | undefined,
  grants: string | undefined,
  start: {
    receiptId: string;
    bindingId: string;
    requestId: string;
    persisted: ResourceStartBindingIntent;
  }
): Promise<StartLimitColumns | { refused: string; limit?: StoppedLimit }> {
  const grantsLimit = item === null ? null : (grants ?? null);
  if (limit === undefined) return { startLimit: null, grantsLimit };
  if (item === null)
    return {
      refused: `Start limit '${limit.name}' counts starts per item, and this start names no item.`,
    };
  const rows = (await query<StartLimitRequestRow>(startLimitRowsSql(), [item.id])).rows.map(
    startLimitRow
  );
  const standing = startLimitStanding(
    limit,
    rows,
    await lastStartLimitReset(query, item.id, limit.resetOn)
  );
  const notGranted = standing.left === 0 ? await useStartGrant(query, item, limit, start) : null;
  if (notGranted !== null) {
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
    const refused = startLimitRefusal(standing, item.key);
    return {
      refused:
        notGranted === 'no_grant' ? refused : `${refused} Its grant was not used: ${notGranted}.`,
      limit: stop,
    };
  }
  return { startLimit: JSON.stringify(limit), grantsLimit };
}

/**
 * Use the operator's grant of `start` past `limit`, or say why not: `no_grant` when there is
 * none to use, or, in words, why the refusal it retries no longer stops the item. Null once used.
 */
async function useStartGrant(
  query: Query,
  item: { id: string; key: string },
  limit: StartLimit,
  start: {
    receiptId: string;
    bindingId: string;
    requestId: string;
    persisted: ResourceStartBindingIntent;
  }
): Promise<string | null> {
  const grant = (
    await query<{ retries: string }>(
      `SELECT CAST(r.retries_receipt_id AS TEXT) AS retries
         FROM remote_agent_start_grants g
         JOIN remote_agent_start_receipts r ON r.id = g.retry_receipt_id
        WHERE g.retry_receipt_id = $1 AND g.binding_id = $2 AND g.item_id = $3
          AND g.limit_name = $4 AND g.request_id IS NULL`,
      [start.receiptId, start.bindingId, item.id, limit.name]
    )
  ).rows[0];
  if (grant === undefined) return 'no_grant';
  const standing = await refusalStanding(query, {
    receiptId: grant.retries,
    bindingId: start.bindingId,
    itemId: item.id,
    workflow: start.persisted.launch.workflowName,
  });
  if (standing.state !== 'outstanding') return refusalStandingText(standing, item.key);
  await query(
    `UPDATE remote_agent_start_grants SET request_id = $3
      WHERE retry_receipt_id = $1 AND binding_id = $2 AND request_id IS NULL`,
    [start.receiptId, start.bindingId, start.requestId]
  );
  return null;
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
