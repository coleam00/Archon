/**
 * Which run repairs which failed run: a restart of it, or a run that supersedes it. The write
 * that ends a repair asks for the runs it repairs (`repairedRuns`), and the reads of open
 * failures for those a repair holds back (`failuresUnderRepair`). A resume is the failed run
 * itself, so it needs neither.
 */
import { isRecord } from '@archon/paths/record';
import {
  OWED_START_BINDING_STATUSES,
  readResourceStartReceiptId,
  RESTART_SOURCE_ACTOR,
} from '@archon/workflows/schemas/resource-start';
import {
  CONTINUATION_METADATA_KEY,
  CONTINUATION_MODES,
} from '@archon/workflows/schemas/run-metadata';
import type { OpenRestart } from '@archon/workflows/schemas/start-acceptance';
import { getDatabase } from './connection';
import { recordedText, storedStartCause } from './item-step';
import type { TransactionQuery } from './resource-slots';
import { sqlInList } from './sql-in-list';
import { liveRunCondition } from './workflow-run-reads';

/**
 * See `IStartAcceptanceStore.openRestarts`. One statement, so a start moving from its binding to
 * a request to a run is seen in one snapshot. A start sent back to preparation left its old
 * request withdrawn and detached, so what is owed is read from the binding first. An acceptance
 * passes its own `query`, to read inside its transaction.
 */
export async function openRestarts(
  runIds: readonly string[],
  query: TransactionQuery = (sql, params) => getDatabase().query(sql, params)
): Promise<ReadonlyMap<string, OpenRestart>> {
  const open = new Map<string, OpenRestart>();
  if (runIds.length === 0) return open;
  const params: unknown[] = [RESTART_SOURCE_ACTOR];
  const owed = `b.preparation_status IN (${sqlInList(params, OWED_START_BINDING_STATUSES)})`;
  const { rows } = await query<{
    id: string;
    source_actor: unknown;
    status: OpenRestart['status'];
    request_id: string | null;
  }>(
    `SELECT CAST(r.id AS TEXT) AS id, r.source_actor, CAST(q.id AS TEXT) AS request_id,
            CASE WHEN ${owed} THEN 'pending' ELSE q.status END AS status
       FROM remote_agent_start_receipts r
       JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id
       LEFT JOIN remote_agent_resource_start_requests q
         ON q.receipt_id = b.receipt_id AND q.binding_id = b.binding_id
       LEFT JOIN remote_agent_workflow_runs w ON w.id = q.id
      WHERE r.source_instance_id = $1
        AND (${owed} OR q.status = 'queued'
          OR (q.status = 'admitted' AND ${liveRunCondition('w')}))
      ORDER BY r.received_at, r.id`,
    params
  );
  for (const row of rows) {
    const cause = storedStartCause({
      id: row.id,
      sourceInstanceId: RESTART_SOURCE_ACTOR,
      sourceActor: row.source_actor,
    });
    if (cause?.kind !== 'restart' || !runIds.includes(cause.runId) || open.has(cause.runId))
      continue;
    open.set(cause.runId, {
      receiptId: row.id,
      status: row.status,
      runId: row.status === 'pending' ? null : row.request_id,
    });
  }
  return open;
}

/**
 * The runs a run repairs: the one its start receipt restarts, and the one it supersedes. Both
 * are asked because a restart handed a checkout to continue records the run that handed it on as
 * the one it continues, not the run it restarts. A run that adopts another repairs none.
 * `failuresUnderRepair` reads the same relation from the failed run's side.
 */
export async function repairedRuns(
  query: TransactionQuery,
  adoptedFrom: string | null,
  metadata: Record<string, unknown>
): Promise<string[]> {
  const continuation = metadata[CONTINUATION_METADATA_KEY];
  const supersedes =
    adoptedFrom !== null &&
    isRecord(continuation) &&
    continuation.mode === CONTINUATION_MODES.supersede;
  const receiptId = readResourceStartReceiptId(metadata);
  const receipt =
    receiptId === undefined
      ? undefined
      : (
          await query<{ source_instance_id: string; source_actor: unknown }>(
            'SELECT source_instance_id, source_actor FROM remote_agent_start_receipts WHERE id = $1',
            [receiptId]
          )
        ).rows[0];
  const cause =
    receiptId === undefined || receipt === undefined
      ? null
      : storedStartCause({
          id: receiptId,
          sourceInstanceId: receipt.source_instance_id,
          sourceActor: receipt.source_actor,
        });
  return [
    ...(supersedes ? [adoptedFrom] : []),
    ...(cause?.kind === 'restart' ? [cause.runId] : []),
  ];
}

/**
 * Which of the failed runs `runIds` a repair of them waits for or runs now: an open restart
 * (`openRestarts`), or a live run on the same item that supersedes it, as a restart in a fresh
 * lane is recorded too. Such a failure is held back, not ended: a repair that is cancelled or
 * withdrawn leaves it listed again. The write side of the relation is `repairedRuns`.
 */
export async function failuresUnderRepair(runIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (runIds.length === 0) return new Set();
  const params: unknown[] = [];
  const superseded = await getDatabase().query<{ id: string }>(
    `SELECT DISTINCT CAST(f.id AS TEXT) AS id
       FROM remote_agent_workflow_runs n
       JOIN remote_agent_workflow_runs f ON f.id = n.adopted_from_run_id AND f.item_id = n.item_id
      WHERE n.adopted_from_run_id IN (${sqlInList(params, runIds)}) AND ${liveRunCondition('n')}
        AND ${recordedText('n.metadata', `${CONTINUATION_METADATA_KEY}.mode`)} = '${CONTINUATION_MODES.supersede}'`,
    params
  );
  return new Set([
    ...(await openRestarts(runIds)).keys(),
    ...superseded.rows.map(row => String(row.id)),
  ]);
}
