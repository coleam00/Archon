/**
 * Refused starts listed on their own item: binding starts a fire, a schedule, a webhook or a
 * label made, refused with a stored reason (`refusal`, see `bindingRefusalSchema`); a linked
 * start refused at its limit, which belongs to its own item rather than to the run that
 * caused it; and a linked start refused before launch, which the stop on its causing run
 * shows too, and which is listed here naming that run (`causedBy`). A start whose refusal
 * is a stop on a causing run on its own item (`causingRunOf` in `item-stops.ts`) is not here
 * while that stop can show it: once a later step moved the item on, such as a sibling binding
 * of the same end that did start, it is listed here naming that run; once the run is deleted
 * the stop has nowhere to show, so it is listed here with no cause. A refusal of a binding
 * that cannot start (`binding` on its refusal) is always listed, naming its causing run, so
 * its kind never depends on whether a sibling started. A run restarted and refused several
 * times is listed once, as its newest refusal: restarting it again is the one action, and the
 * newest refusal holds the current cause.
 */
import {
  storedBindingRefusalSchema,
  type BindingRefusal,
  type RefusalCause,
  refusedStartRetryable,
} from '@archon/workflows/schemas/binding-refusal';
import { RESOURCE_START_METADATA_KEY } from '@archon/workflows/schemas/resource-start';
import { getDatabase, getDialect } from './connection';
import { heldIntent } from './install-hold';
import { launchRunsStep, stepRun, storedStartCause } from './item-step';
import { causingRunOf, steppedPast } from './item-stops';
import type { TransactionQuery } from './resource-slots';
import { parseStoredJson } from './stored-intent';
import { toIsoTimestamp } from './timestamps';
import { getLog } from './workflow-run-shared';

/** A refused start no run caused, as stored; `store-adapter` places it in its project. */
export interface StoredRefusedStart {
  receiptId: string;
  bindingId: string;
  hostId: string | null;
  workflow: string | null;
  cwd: string | null;
  itemKey: string;
  refusal: BindingRefusal;
  refusedAt: string;
  /** The run on another item whose end or settled asks caused the start, or null. */
  causedBy: RefusalCause | null;
  /**
   * The codebase of that causing run, or null. `store-adapter` places the start by its `cwd`,
   * or by this when the cwd gives none: an older binary stored no intent for a hand-off
   * refusal, and a run-caused start is in its causing run's project by construction.
   */
  causeCodebaseId: string | null;
  /** The run the start restarts, when `archon workflow restart` recorded it, or null. */
  restartOf: string | null;
  /** `archon trigger retry` can start it again: it recorded its start (`refusedStartRetryable`). */
  retryable: boolean;
}

/**
 * The rejected binding starts on an item that recorded why (`refusal`) and that no run
 * caused, unless the same binding has since started a step on the same item key: its
 * prepared launch runs a step (`launchRunsStep`), so a start of an observing workflow under
 * the binding clears nothing. A rejection with no item key (the source could not map one)
 * names nothing to list it on, and one an older binary wrote has no `refusal`; both stay in
 * `archon trigger list` only. A refusal a retry receipt retries is listed as that retry.
 * Oldest refusal first, as `listStoredRefusedStarts` reads it, so a later row of the same
 * restart replaces an earlier one; SQLite records seconds, so of two refusals in one second
 * either may be the one listed.
 */
export const refusedStartBindingsSql = `SELECT b.receipt_id, b.binding_id, b.host_id, b.intent, b.refusal,
            b.updated_at, COALESCE(b.item_key, r.item_key) AS item_key,
            r.source_instance_id, r.source_actor
       FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
      WHERE b.preparation_status = 'rejected' AND b.refusal IS NOT NULL
        AND COALESCE(b.item_key, r.item_key) IS NOT NULL
        -- A retried refusal is listed as its retry, not beside it.
        AND NOT EXISTS (SELECT 1 FROM remote_agent_start_receipts rr
                          JOIN remote_agent_start_receipt_bindings rb ON rb.receipt_id = rr.id
                         WHERE rr.retries_receipt_id = b.receipt_id
                           AND rb.binding_id = b.binding_id)
      ORDER BY b.updated_at, b.binding_id`;

export async function listStoredRefusedStarts(): Promise<StoredRefusedStart[]> {
  const rows = await getDatabase().query<{
    receipt_id: string;
    binding_id: string;
    host_id: string | null;
    intent: unknown;
    item_key: string;
    refusal: unknown;
    updated_at: string | Date;
    source_instance_id: string | null;
    source_actor: unknown;
  }>(refusedStartBindingsSql);
  const db = getDatabase();
  const query: TransactionQuery = (sql, params) => db.query(sql, params);
  const steppedSince = await laterStepStarts();
  const starts: StoredRefusedStart[] = [];
  for (const row of rows.rows) {
    if (steppedSince.has(JSON.stringify([String(row.receipt_id), row.binding_id]))) continue;
    const refusal = storedBindingRefusalSchema.safeParse(parseStoredJson(row.refusal));
    if (!refusal.success) {
      getLog().warn(
        { receiptId: row.receipt_id, bindingId: row.binding_id },
        'refused_start.refusal_unreadable'
      );
      continue;
    }
    const causedBy = await causingRunOf(query, {
      receiptId: String(row.receipt_id),
      bindingId: row.binding_id,
      atLimit: refusal.data.reason === 'start_limit',
    });
    // A stop on its causing run shows it while that run is its own item's newest step. A
    // binding that cannot start (`binding`) is listed whatever the item's standing: the
    // operator fixes the file, which the stop does not name as its own entry.
    if (
      causedBy !== undefined &&
      causedBy.itemKey === row.item_key &&
      refusal.data.binding === undefined &&
      !(await steppedPast(query, causedBy.runId))
    )
      continue;
    const intent = heldIntent(row.intent);
    const cause = storedStartCause({
      id: String(row.receipt_id),
      sourceInstanceId: row.source_instance_id,
      sourceActor: row.source_actor,
    });
    starts.push({
      receiptId: String(row.receipt_id),
      bindingId: row.binding_id,
      hostId: row.host_id,
      workflow: intent?.workflow ?? null,
      cwd: intent?.cwd ?? null,
      itemKey: row.item_key,
      refusal: refusal.data,
      refusedAt: toIsoTimestamp(row.updated_at),
      causedBy:
        causedBy === undefined ? null : { runId: causedBy.runId, workflow: causedBy.workflow },
      causeCodebaseId: causedBy?.codebaseId ?? null,
      restartOf: cause?.kind === 'restart' ? cause.runId : null,
      retryable: refusedStartRetryable(row.intent, refusal.data),
    });
  }
  // A restarted run lists only its newest refusal, the last of its rows that is still listed.
  const newestOf = new Map(starts.map((start, index) => [start.restartOf, index]));
  return starts.filter(
    (start, index) => start.restartOf === null || newestOf.get(start.restartOf) === index
  );
}

/**
 * The refused binding starts, as `[receiptId, bindingId]` keys, whose binding has since
 * completed a preparation on the same item key whose launch runs a step.
 */
async function laterStepStarts(): Promise<Set<string>> {
  const later = await getDatabase().query<{
    receipt_id: string;
    binding_id: string;
    launch: unknown;
  }>(
    `SELECT b.receipt_id, b.binding_id, q.launch
       FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
       JOIN remote_agent_start_receipt_bindings l
         ON l.binding_id = b.binding_id AND l.preparation_status = 'complete'
        AND l.updated_at > b.updated_at
       JOIN remote_agent_start_receipts lr ON lr.id = l.receipt_id
        AND COALESCE(l.item_key, lr.item_key) = COALESCE(b.item_key, r.item_key)
       LEFT JOIN remote_agent_resource_start_requests q
         ON q.receipt_id = l.receipt_id AND q.binding_id = l.binding_id
      WHERE b.preparation_status = 'rejected' AND b.refusal IS NOT NULL`
  );
  return new Set(
    later.rows
      .filter(row => launchRunsStep(row.launch ?? null) === 'step')
      .map(row => JSON.stringify([String(row.receipt_id), row.binding_id]))
  );
}

/**
 * True when a top-level step started on item `itemId` after the start was refused: the item
 * moved on. A run that observes the item (`stepRun`) moves nothing on, and neither does a
 * start of the same delivery, such as a sibling binding of the run end that caused it, which
 * is no answer to this refusal. Compared with the binding's own timestamp in SQL, so both sides
 * share a format; SQLite records seconds, so a run in the refusal's second leaves it listed.
 */
export async function itemRanSince(
  itemId: string,
  start: Pick<StoredRefusedStart, 'receiptId' | 'bindingId'>,
  query: TransactionQuery = (sql, params) => getDatabase().query(sql, params)
): Promise<boolean> {
  const receiptOf = getDialect().jsonText('w.metadata', `${RESOURCE_START_METADATA_KEY}.receiptId`);
  const result = await query(
    `SELECT 1 FROM remote_agent_workflow_runs w
      WHERE w.item_id = $1 AND w.parent_run_id IS NULL AND ${stepRun('w')}
        AND w.started_at > (SELECT b.updated_at FROM remote_agent_start_receipt_bindings b
                             WHERE b.receipt_id = $2 AND b.binding_id = $3)
        AND NOT EXISTS (SELECT 1 FROM remote_agent_start_receipts sibling
                          JOIN remote_agent_start_receipts refused ON refused.id = $2
                         WHERE CAST(sibling.id AS TEXT) = ${receiptOf}
                           AND sibling.delivery_id = refused.delivery_id)
      LIMIT 1`,
    [itemId, start.receiptId, start.bindingId]
  );
  return result.rows.length > 0;
}
