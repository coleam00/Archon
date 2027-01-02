/**
 * What replaces a refused start, and the write that ends it: the one owner of both.
 *
 * - On an item: a run of its workflow there that the refusal did not see (`standInFor`), unless an
 *   event made the start. Any other work on the item goes on beside the missing step.
 * - A start an event made (a webhook, a label, a comment): nothing. Later work cannot read the
 *   event, so it does not answer it, on an item or on none (`refusalStandsAlone`).
 * - A later start of the same thing (`laterStartOf`). For a start on an item that a run's end, its
 *   failure or its settled asks caused: of the same rule on that item. For a timer's: of the same
 *   rule on the same item, or on none. Either way a fire by hand is one. For a restart: of the
 *   same run.
 * - Any other start on no item (a fire, a run's end): nothing. Each stands until it is retried or
 *   withdrawn.
 *
 * A refusal an older binary recorded (`byOlderRule`) keeps that binary's rule, so an update neither
 * lists old ones again nor closes ones still listed: any later work on its item answers it
 * (`laterWorkOn`).
 *
 * A refused restart also closes when the failure it was to repair ends, whatever ends it: that write
 * owns it (`endFailures` in `item-failures.ts`), since the restart is then no missing step.
 *
 * The transaction that records the later work closes the refusal and names that work
 * (`closeReplaced`), so its end outlives the run. A message its source refused before a start was
 * recorded (`refusalRedelivers`) is never closed either, though a run that stands in for it takes
 * it off the list: only the message itself, whose content may be kept, starts it.
 *
 * Reads ask the same two questions of a refusal still open (`refusalStanding` and the lists of
 * refused starts, through `replacedByStart` and `answeredBy`), since its end is not always stored:
 * an older binary may have recorded the later work, the refusal may have no recorded project, it
 * may have been retried, or its write and the later work's may have overlapped without seeing each
 * other.
 */
import {
  madeByEvent,
  refusalRedelivers,
  refusalStandsAlone,
  storedBindingRefusalSchema,
} from '@archon/workflows/schemas/binding-refusal';
import {
  OPERATOR_START_SOURCE_ACTOR,
  RESOURCE_START_METADATA_KEY,
  type StartCause,
} from '@archon/workflows/schemas/resource-start';
import { codebaseProjectKey } from './codebase-project-key';
import { getDatabaseType, getDialect } from './connection';
import { heldIntent } from './install-hold';
import { notSeen, runTree, unseenRuns } from './item-runs-seen';
import { stepRun, storedStartCause } from './item-step';
import { causingRun } from './item-stops';
import type { TransactionQuery } from './resource-slots';
import { retryingReceiptSql } from './retry-chain';
import { parseStoredJson } from './stored-intent';

/** A refused start: binding `bindingId` of receipt `receiptId`. */
interface Refusal {
  receiptId: string;
  bindingId: string;
}

/** A refused start's row as `REFUSAL_SELECT` reads it. */
export interface RefusedStartRow {
  receipt_id: string;
  binding_id: string;
  start_id: string | null;
  codebase_id: string | null;
  host_id: string | null;
  intent: unknown;
  item_key: string | null;
  refusal: unknown;
  runs_seen_recorded: unknown;
  item_ends_seen: number | string | null;
  replaced_at: unknown;
  replaced_by: string | null;
  updated_at: string | Date;
  source_instance_id: string;
  source_actor: unknown;
  delivery_id: string | null;
  fired_source: unknown;
  received_at: string | Date;
}

/** The columns of a `RefusedStartRow`, of binding `b` and its receipt `r`. */
export const REFUSAL_COLUMNS = `b.receipt_id, b.binding_id, b.start_id, b.codebase_id, b.host_id, b.intent, b.refusal,
            b.runs_seen_recorded, b.item_ends_seen, b.replaced_at, CAST(b.replaced_by AS TEXT) AS replaced_by, b.updated_at, COALESCE(b.item_key, r.item_key) AS item_key,
            r.source_instance_id, r.source_actor, r.delivery_id, r.fired_source, r.received_at`;

/** A refused start's row, whatever its status is now: a closed one keeps its refusal. */
export const REFUSAL_SELECT = `SELECT ${REFUSAL_COLUMNS}
       FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id`;

/** SQL true for a refusal nothing ended: not retried, withdrawn or replaced. */
export const OPEN_REFUSAL = `b.preparation_status = 'rejected' AND b.refusal IS NOT NULL
        AND NOT EXISTS (${retryingReceiptSql})`;

/** A stored refusal as it reads, or undefined when it does not. */
export const storedRefusal = (refusal: unknown) =>
  storedBindingRefusalSchema.safeParse(parseStoredJson(refusal)).data;

/** The runs refusal `$2`/`$3` saw, in `remote_agent_refused_start_runs`. */
const REFUSAL_SAW = {
  table: 'remote_agent_refused_start_runs',
  of: 'k.receipt_id = $2 AND k.binding_id = $3',
} as const;

/** The parameters after the item that name refusal `row` and its cause: `$2` to `$5`. */
const refusalParams = (row: RefusedStartRow): unknown[] => [
  row.receipt_id,
  row.binding_id,
  causingRun(row.source_actor) === undefined ? null : row.source_actor,
  row.delivery_id,
];

/**
 * SQL true for top-level run `s` unless the refusal's own cause started it (`refusalParams`): the
 * same receipt (another binding of one event), or, for a start an engine event caused, a receipt
 * of that event (`causingRun`: a sibling binding of the run end, run failure or settled asks that
 * caused it, which the engine writes as one receipt per trigger file under the same source actor
 * and delivery). A later failure of the same run is a delivery of its own.
 */
const ofAnotherCause = (): string => {
  const startedBy = getDialect().jsonText('s.metadata', `${RESOURCE_START_METADATA_KEY}.receiptId`);
  // The id column itself is compared, so the receipt is found by its key and not by a scan of all.
  const receiptOf = getDatabaseType() === 'sqlite' ? startedBy : `CAST(${startedBy} AS UUID)`;
  return `NOT EXISTS (SELECT 1 FROM remote_agent_start_receipts sibling
                          WHERE sibling.id = ${receiptOf}
                            AND (sibling.id = $2
                              OR (sibling.source_actor = $4 AND sibling.delivery_id = $5)))`;
};

/**
 * The run on item `itemId` that answers refused start `row`, or null, by the rule of the binary
 * that recorded it. Nothing answers a start that stands alone (`standsAlone`).
 */
export async function answeredBy(
  query: TransactionQuery,
  row: RefusedStartRow,
  itemId: string
): Promise<string | null> {
  if (standsAlone(row)) return null;
  return byOlderRule(row) ? laterWorkOn(query, row, itemId) : standInFor(query, row, itemId);
}

/**
 * The run that stands in for refused start `row` on item `itemId`, or null: a top-level run of its
 * workflow there, one that observes the item included, that the refusal did not see or that was
 * resumed since (`notSeen`), and that another cause started.
 */
async function standInFor(
  query: TransactionQuery,
  row: RefusedStartRow,
  itemId: string
): Promise<string | null> {
  const workflow = heldIntent(row.intent)?.workflow;
  if (workflow === undefined) return null;
  const { rows } = await query<{ id: string }>(
    `SELECT CAST(s.id AS TEXT) AS id FROM remote_agent_workflow_runs s
      WHERE s.item_id = $1 AND s.workflow_name = $6
        AND ${ofAnotherCause()} AND ${notSeen(REFUSAL_SAW, 's')}
      ORDER BY s.started_at LIMIT 1`,
    [itemId, ...refusalParams(row), workflow]
  );
  return rows[0]?.id ?? null;
}

/** Whether a step is on item `itemId`, or below one, that refusal `row` did not see, whatever its cause. */
export async function steppedSince(
  query: TransactionQuery,
  row: RefusedStartRow,
  itemId: string
): Promise<boolean> {
  // One that recorded no runs cannot say which are new.
  if (byOlderBinary(row)) return false;
  const { rows } = await query(`${unseenRuns(REFUSAL_SAW, runTree('$1'))} LIMIT 1`, [
    itemId,
    row.receipt_id,
    row.binding_id,
  ]);
  return rows.length > 0;
}

/**
 * The older rule (`byOlderRule`): the first work on item `itemId` since refused start `row`, or
 * null. It is a step the refusal did not see, or a run it saw resumed since (`item-runs-seen.ts`),
 * or a run below one, that another cause started.
 *
 * A binary older still recorded no runs (`runs_seen_recorded` is null), so for its refusals "a
 * step it did not see" is a step started on the item after the row was last written. That covers a
 * start an event made too; its end is not stored.
 */
async function laterWorkOn(
  query: TransactionQuery,
  row: RefusedStartRow,
  itemId: string
): Promise<string | null> {
  // $3 names the binding: in the snapshot's key, or the older binary's row and its time.
  const unseen = await query<{ id: string }>(
    byOlderBinary(row)
      ? `${runTree('$1', {
          steps: `${ofAnotherCause()} AND s.started_at > (SELECT b.updated_at
                     FROM remote_agent_start_receipt_bindings b
                    WHERE b.receipt_id = $2 AND b.binding_id = $3)`,
        })} SELECT CAST(t.id AS TEXT) AS id FROM tree t LIMIT 1`
      : `${unseenRuns(REFUSAL_SAW, runTree('$1', { steps: ofAnotherCause() }))} LIMIT 1`,
    [itemId, ...refusalParams(row)]
  );
  return unseen.rows[0]?.id ?? null;
}

/**
 * The start that replaced refused start `row` by being a later start of the same thing, or null: of
 * the same rule on the same item, for a timer's also on none, or a restart of the same run (each restart of a run
 * writes the same source actor text). Starts are ordered by when their receipts were received, and
 * at one time by insertion. A binding that matched nothing, or an event its source rejected, made
 * no start. A start that was withdrawn still counts: it brings no earlier refusal back.
 */
async function laterStartOf(query: TransactionQuery, row: RefusedStartRow): Promise<string | null> {
  const params: unknown[] = [row.source_instance_id, row.binding_id];
  const same = sameThing(params, row);
  return same === null ? null : nextStart(query, row, params, same);
}

/**
 * Whether an older binary refused start `row` on no item and any later start of its binding
 * exists: the rule that binary listed it by, so an update does not list years of old refusals.
 * Only the lists ask: it is no end, and nothing stores it.
 */
async function hiddenByOlderRule(query: TransactionQuery, row: RefusedStartRow): Promise<boolean> {
  // Operators' starts share one binding without being starts of one thing.
  if (
    !byOlderBinary(row) ||
    row.item_key !== null ||
    row.source_instance_id === OPERATOR_START_SOURCE_ACTOR
  )
    return false;
  return (await nextStart(query, row, [row.source_instance_id, row.binding_id], '')) !== null;
}

/** Whether a later start takes open refusal `row` off every list of refused starts. */
export const replacedByStart = async (
  query: TransactionQuery,
  row: RefusedStartRow
): Promise<boolean> =>
  (await laterStartOf(query, row)) !== null || (await hiddenByOlderRule(query, row));

/** The first start of `row`'s binding after it that `same` admits (`$1` and `$2` name the binding). */
async function nextStart(
  query: TransactionQuery,
  row: RefusedStartRow,
  params: unknown[],
  same: string
): Promise<string | null> {
  if (refusalRedelivers(storedRefusal(row.refusal))) return null;
  const tie = getDialect().rowOrderTieBreaker;
  const after = params.push(row.receipt_id);
  for (;;) {
    const { rows } = await query<{ receipt_id: string; start_id: string | null; refusal: unknown }>(
      `SELECT CAST(lr.id AS TEXT) AS receipt_id, CAST(lb.start_id AS TEXT) AS start_id, lb.refusal
         FROM remote_agent_start_receipts refused
         JOIN remote_agent_start_receipts lr ON lr.source_instance_id = $1
          AND (lr.received_at > refused.received_at
            OR (lr.received_at = refused.received_at AND lr.${tie} > refused.${tie}))
         JOIN remote_agent_start_receipt_bindings lb ON lb.receipt_id = lr.id
          AND lb.binding_id = $2 AND lb.preparation_status <> 'unmatched'
        WHERE refused.id = $${String(after)}${same}
        ORDER BY lr.received_at, lr.${tie} LIMIT 1`,
      params
    );
    const [later] = rows;
    if (later === undefined) return null;
    // One an older binary recorded may have no id of its own; its receipt names it.
    if (!refusalRedelivers(storedRefusal(later.refusal))) return later.start_id ?? later.receipt_id;
    params[after - 1] = later.receipt_id;
  }
}

/** What caused refused start `row`; null when its receipt's actor does not read. */
const causeOf = (row: RefusedStartRow): StartCause | null =>
  storedStartCause({
    id: String(row.receipt_id),
    sourceInstanceId: row.source_instance_id,
    sourceActor: row.source_actor,
  });

/** Whether an older binary recorded refusal `row`: every current one marks the runs it saw. */
const byOlderBinary = (row: RefusedStartRow): boolean => (row.runs_seen_recorded ?? null) === null;

/**
 * Whether refusal `row` is read by the older rule, that any later work on its item answers it: a
 * binary from before `item_ends_seen` recorded it.
 */
export const byOlderRule = (row: RefusedStartRow): boolean => row.item_ends_seen === null;

/** Whether refused start `row` stands until it is retried, whatever starts later (`refusalStandsAlone`). */
export const standsAlone = (row: RefusedStartRow): boolean =>
  !byOlderBinary(row) &&
  refusalStandsAlone({
    cause: causeOf(row),
    firedSource: row.fired_source,
    intent: row.intent,
    refusal: storedRefusal(row.refusal),
  });

/** SQL naming the later starts (`lr`, `lb`) that are of the same thing as `row`; null when none is. */
function sameThing(params: unknown[], row: RefusedStartRow): string | null {
  const key = 'COALESCE(lb.item_key, lr.item_key)';
  const onSameItem = (): string => ` AND ${key} = $${String(params.push(row.item_key))}`;
  switch (causeOf(row)?.kind) {
    case 'restart':
      return ` AND lr.source_actor = $${String(params.push(row.source_actor))}`;
    case 'timer':
      return row.item_key === null ? ` AND ${key} IS NULL` : onSameItem();
    case 'run_ended':
    case 'run_failed':
    case 'asks_settled':
    case 'limit_used_up':
      return row.item_key === null ? null : onSameItem();
    default:
      return null;
  }
}

/**
 * SQL for the item that run row `run` is on, when an open refusal names its key; null otherwise.
 * The item is the root's: a top-level run that observes it counts, as it can stand in for a start
 * of its own workflow, and a run below an observer does not. The write that creates or
 * resumes a run reads it in a statement it sends anyway, for `closeRefusalsMovedOnBy`: that write
 * holds the install-wide admission lock, where each further statement costs every machine a round
 * trip. `run` is read by its columns, as a row just inserted is not visible to its own statement.
 */
export const refusedItemOf = (run: string): string => `(SELECT i.id FROM remote_agent_items i
    WHERE i.id = CASE WHEN ${run}.parent_run_id IS NULL
        THEN ${run}.item_id
        ELSE (WITH RECURSIVE up(id, parent_run_id) AS (
            SELECT p.id, p.parent_run_id FROM remote_agent_workflow_runs p WHERE p.id = ${run}.parent_run_id
            UNION SELECT p.id, p.parent_run_id FROM remote_agent_workflow_runs p JOIN up u ON p.id = u.parent_run_id)
          SELECT s.item_id FROM up JOIN remote_agent_workflow_runs s ON s.id = up.id
           WHERE up.parent_run_id IS NULL AND ${stepRun('s')})
        END
      AND EXISTS (SELECT 1 FROM remote_agent_start_receipt_bindings b
                    JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
                   WHERE ${OPEN_REFUSAL} AND COALESCE(b.item_key, r.item_key) = i.key))`;

/**
 * Inside the write that creates or resumes a run, close the refused starts on item `itemId` that it
 * answers (`answeredBy`); null, when none is open there, does nothing (`refusedItemOf`). A refusal
 * names its item by key, so only one whose recorded project is the item's is closed; any other is
 * left to the read, which places it by its folder.
 *
 * It writes binding rows only and takes no turn of a refused start: a retry takes that turn before
 * the run it restarts, and a resume holds its run already. A retry that commits beside this one
 * stands, and the end is then not read (`inspectBinding`).
 */
export async function closeRefusalsMovedOnBy(
  query: TransactionQuery,
  itemId: string | null
): Promise<void> {
  if (itemId === null) return;
  const [item] = (
    await query<{ key: string; project_key: string }>(
      'SELECT key, project_key FROM remote_agent_items WHERE id = $1',
      [itemId]
    )
  ).rows;
  if (item === undefined) return;
  for (const row of await openRefusals(query, 'COALESCE(b.item_key, r.item_key) = $1', [
    item.key,
  ])) {
    if ((await codebaseProjectKey(query, row.codebase_id ?? undefined)) !== item.project_key)
      continue;
    const refusal = { receiptId: String(row.receipt_id), bindingId: row.binding_id };
    const by = await answeredBy(query, row, itemId);
    if (by !== null) await closeReplaced(query, refusal, by);
  }
}

/**
 * Inside the write that records the starts of receipt `receiptId`, or refuses one, close every
 * refused start from its source that a later start of the same thing replaced
 * (`laterStartOf`). A fire of the rule by hand is such a later start. The start refused now
 * may be closed itself: a tick can be refused after the next one was recorded.
 */
export async function closeRefusalsReplacedByStart(
  query: TransactionQuery,
  receiptId: string
): Promise<void> {
  const open = await openRefusals(
    query,
    `r.source_instance_id =
        (SELECT source_instance_id FROM remote_agent_start_receipts WHERE id = $1)`,
    [receiptId]
  );
  for (const row of open) {
    const by = await laterStartOf(query, row);
    if (by === null) continue;
    const refusal = { receiptId: String(row.receipt_id), bindingId: row.binding_id };
    await closeReplaced(query, refusal, by);
  }
}

/**
 * The open refusals `where` names that later work may close, in one order, so two writes never
 * cross. A start an event made is never one, whichever binary recorded it.
 */
async function openRefusals(
  query: TransactionQuery,
  where: string,
  params: unknown[]
): Promise<RefusedStartRow[]> {
  const { rows } = await query<RefusedStartRow>(
    `${REFUSAL_SELECT} WHERE ${OPEN_REFUSAL} AND ${where} ORDER BY b.receipt_id, b.binding_id`,
    params
  );
  return rows.filter(
    row =>
      !refusalRedelivers(storedRefusal(row.refusal)) && !madeByEvent(causeOf(row), row.fired_source)
  );
}

/**
 * The one write of the end: as for a withdrawal, the status becomes `complete`, which no binary
 * claims, lists as refused or retries, and the refusal and its error stay.
 */
async function closeReplaced(
  query: TransactionQuery,
  { receiptId, bindingId }: Refusal,
  by: string
): Promise<void> {
  const now = getDialect().now();
  await query(
    `UPDATE remote_agent_start_receipt_bindings AS b
        SET preparation_status = 'complete', replaced_at = ${now}, replaced_by = $3, updated_at = ${now}
      WHERE b.receipt_id = $1 AND b.binding_id = $2 AND ${OPEN_REFUSAL}`,
    [receiptId, bindingId, by]
  );
}
