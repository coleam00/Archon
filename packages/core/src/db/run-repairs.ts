/**
 * Which runs are one failure: a run, the restarts of it and the runs that supersede it
 * (`runsOfOneFailure`). The write that ends one of them ends the failure of the others, and the
 * reads of open failures hold one back while another waits or runs (`failuresUnderRepair`).
 */
import {
  OWED_START_BINDING_STATUSES,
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
 * For each run of `runIds`, every run that is one piece of work with it, itself included: the
 * runs linked, in either direction and through any number of runs, by a restart or by superseding
 * one another on the same item. So a run, its restarts, their restarts and its resumes are one
 * failure, and the run of them that ends last says how it stands. A restart is read from its
 * receipt, since one handed a checkout to continue records the run that handed it on, not the run
 * it restarts. A run that adopts another is work of its own.
 */
export async function runsOfOneFailure(
  query: TransactionQuery,
  runIds: readonly string[]
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  if (runIds.length === 0) return new Map();
  const links = new Map<string, Set<string>>();
  const link = (a: string, b: string): void => {
    links.set(a, (links.get(a) ?? new Set()).add(b));
    links.set(b, (links.get(b) ?? new Set()).add(a));
  };
  // People restart runs, so these are few; the actor is JSON text that only its reader reads.
  const restarts = await query<{ id: string; source_actor: unknown; run_id: string }>(
    `SELECT CAST(r.id AS TEXT) AS id, r.source_actor, CAST(q.id AS TEXT) AS run_id
       FROM remote_agent_start_receipts r
       JOIN remote_agent_resource_start_requests q ON q.receipt_id = r.id
      WHERE r.source_instance_id = $1 AND q.status = 'admitted'`,
    [RESTART_SOURCE_ACTOR]
  );
  for (const row of restarts.rows) {
    const cause = storedStartCause({
      id: row.id,
      sourceInstanceId: RESTART_SOURCE_ACTOR,
      sourceActor: row.source_actor,
    });
    if (cause?.kind === 'restart') link(row.run_id, cause.runId);
  }
  // Superseding runs are read step by step from the runs asked for, never from the history.
  const visited = new Set<string>();
  for (let next = [...new Set(runIds)]; next.length > 0; ) {
    for (const id of next) visited.add(id);
    const params: unknown[] = [];
    const ids = sqlInList(params, next);
    const superseding = (column: string): string =>
      `SELECT CAST(n.id AS TEXT) AS id, CAST(f.id AS TEXT) AS superseded
         FROM remote_agent_workflow_runs n
         JOIN remote_agent_workflow_runs f ON f.id = n.adopted_from_run_id AND f.item_id = n.item_id
        WHERE n.${column} IN (${ids})
          AND ${recordedText('n.metadata', `${CONTINUATION_METADATA_KEY}.mode`)} = '${CONTINUATION_MODES.supersede}'`;
    const { rows } = await query<{ id: string; superseded: string }>(
      `${superseding('id')} UNION ${superseding('adopted_from_run_id')}`,
      params
    );
    for (const row of rows) link(row.id, row.superseded);
    next = [...new Set(next.flatMap(id => [...(links.get(id) ?? [])]))].filter(
      id => !visited.has(id)
    );
  }
  return new Map(runIds.map(id => [id, linkedTo(id, links)]));
}

/** The runs `links` leads to from `runId`, itself included; a Set also visits what joins it. */
function linkedTo(
  runId: string,
  links: ReadonlyMap<string, ReadonlySet<string>>
): ReadonlySet<string> {
  const found = new Set([runId]);
  for (const id of found) for (const other of links.get(id) ?? []) found.add(other);
  return found;
}

/**
 * Which of the failed runs `runIds` a repair waits for or runs now: a run of the same failure
 * (`runsOfOneFailure`) is live, or has an open restart (`openRestarts`). Such a failure is held
 * back, not ended: a repair that is cancelled or withdrawn leaves it listed again.
 */
export async function failuresUnderRepair(runIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (runIds.length === 0) return new Set();
  const query: TransactionQuery = (sql, params) => getDatabase().query(sql, params);
  const failures = await runsOfOneFailure(query, runIds);
  const runs = [...new Set([...failures.values()].flatMap(ids => [...ids]))];
  const restarted = await openRestarts(runs);
  const params: unknown[] = [];
  const live = await query<{ id: string }>(
    `SELECT CAST(r.id AS TEXT) AS id FROM remote_agent_workflow_runs r
      WHERE r.id IN (${sqlInList(params, runs)}) AND ${liveRunCondition('r')}`,
    params
  );
  const repairing = new Set([...restarted.keys(), ...live.rows.map(row => row.id)]);
  return new Set(
    [...failures].flatMap(([id, ids]) => ([...ids].some(run => repairing.has(run)) ? [id] : []))
  );
}
