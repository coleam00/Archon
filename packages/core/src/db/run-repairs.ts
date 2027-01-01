/**
 * Which runs are one failure: a run, the restarts of it and the runs that supersede it
 * (`runsOfOneFailure`). The write that ends one of them ends the failure of the others, and the
 * reads of open failures hold one back while another waits or runs (`runsUnderRepair`). A run
 * whose work is a timer's carries that timer from its creation (`newRunMetadata`), and the runs of
 * one timer on no item end each other's failures too (`item-failures.ts`).
 */
import {
  readRunTimer,
  RUN_TIMER_METADATA_KEY,
  type RunTimer,
} from '@archon/workflows/schemas/item-role';
import {
  OWED_START_BINDING_STATUSES,
  readResourceStartOrigin,
  RESTART_SOURCE_ACTOR,
  type StartCause,
} from '@archon/workflows/schemas/resource-start';
import {
  CONTINUATION_METADATA_KEY,
  CONTINUATION_MODES,
  initialRunMetadata,
  readContinuationMode,
} from '@archon/workflows/schemas/run-metadata';
import { startIdOf } from '@archon/workflows/resource-start-store';
import type { OpenRestart, RunRepair } from '@archon/workflows/schemas/start-acceptance';
import { getDatabase } from './connection';
import { recordedText, storedStartCause } from './item-step';
import type { TransactionQuery } from './resource-slots';
import { sqlInList } from './sql-in-list';
import { normalizeMetadata } from './workflow-run-normalization';
import { liveRunCondition } from './workflow-run-reads';

/**
 * See `IStartAcceptanceStore.openRestarts`. An acceptance passes its own `query`, to read inside
 * its transaction.
 */
export async function openRestarts(
  runIds: readonly string[],
  query: TransactionQuery = (sql, params) => getDatabase().query(sql, params)
): Promise<ReadonlyMap<string, OpenRestart>> {
  if (runIds.length === 0) return new Map();
  const open = await readOpenRestarts(query);
  return new Map([...open].filter(([runId]) => runIds.includes(runId)));
}

/**
 * Every open restart, by the restarted run's id. One statement, so a start moving from its binding
 * to a request to a run is seen in one snapshot. A start sent back to preparation left its old
 * request withdrawn and detached, so what is owed is read from the binding first.
 */
async function readOpenRestarts(
  query: TransactionQuery
): Promise<ReadonlyMap<string, OpenRestart>> {
  const open = new Map<string, OpenRestart>();
  const params: unknown[] = [RESTART_SOURCE_ACTOR];
  const owed = `b.preparation_status IN (${sqlInList(params, OWED_START_BINDING_STATUSES)})`;
  const { rows } = await query<{
    id: string;
    source_actor: unknown;
    status: OpenRestart['status'];
    request_id: string | null;
    start_id: string | null;
  }>(
    `SELECT CAST(r.id AS TEXT) AS id, r.source_actor, CAST(q.id AS TEXT) AS request_id, b.start_id,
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
    if (cause?.kind !== 'restart' || open.has(cause.runId)) continue;
    open.set(cause.runId, {
      startId: startIdOf({ requestId: row.request_id, recordedId: row.start_id }),
      receiptId: row.id,
      status: row.status,
      runId: row.status === 'pending' ? null : row.request_id,
    });
  }
  return open;
}

/**
 * For each run of `runIds`, every run that is one piece of work with it, itself included: the runs
 * linked, in either direction and through any number of runs, by a restart or by superseding one
 * another, where the superseded run is on no item or both are on the same one. So a run, its
 * restarts, their restarts and its resumes are one failure, and the run of them that ends last
 * says how it stands. For a run on an item, no run on another item is among them, even when both
 * supersede one failed run on no item. That failed run, asked for itself, is one with both, so the
 * relation is not symmetric. A restart is read from its receipt, since one handed a checkout to
 * continue records the run that handed it on, not the run it restarts. A run that adopts another
 * is work of its own.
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
         JOIN remote_agent_workflow_runs f ON f.id = n.adopted_from_run_id
          AND (f.item_id IS NULL OR f.item_id = n.item_id)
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
  const params: unknown[] = [];
  const { rows } = await query<{ id: string; item_id: string | null }>(
    `SELECT CAST(id AS TEXT) AS id, CAST(item_id AS TEXT) AS item_id
       FROM remote_agent_workflow_runs WHERE id IN (${sqlInList(params, [...visited])})`,
    params
  );
  const items = new Map(rows.map(row => [row.id, row.item_id]));
  return new Map(runIds.map(id => [id, linkedTo(id, links, items)]));
}

/**
 * The runs `links` leads to from `runId`, itself included; a Set also visits what joins it. From a
 * run on an item (`items`), the walk never goes onto a run on another item, nor past one.
 */
function linkedTo(
  runId: string,
  links: ReadonlyMap<string, ReadonlySet<string>>,
  items: ReadonlyMap<string, string | null>
): ReadonlySet<string> {
  const item = items.get(runId) ?? null;
  const found = new Set([runId]);
  for (const id of found)
    for (const other of links.get(id) ?? [])
      if (item === null || (items.get(other) ?? item) === item) found.add(other);
  return found;
}

/**
 * The runs that are one failure (`runsOfOneFailure`) with a run that is live or has an open restart
 * (`readOpenRestarts`), less the live ones, each with what repairs it now: its own open restart
 * first, then a live run, then the open restart of another of them. A failed run among
 * them is held back from attention, not ended: a repair that is cancelled or withdrawn leaves it
 * listed again. Read from the few repairs under way, never from the failures.
 */
export async function runsUnderRepair(): Promise<ReadonlyMap<string, RunRepair>> {
  const query: TransactionQuery = (sql, params) => getDatabase().query(sql, params);
  // Restarts first: one whose run starts in between is then live in the second read.
  const restarted = await readOpenRestarts(query);
  const { rows } = await query<{ id: string }>(
    `SELECT CAST(r.id AS TEXT) AS id FROM remote_agent_workflow_runs r
      WHERE r.parent_run_id IS NULL AND ${liveRunCondition('r')}`
  );
  const live = new Set(rows.map(row => row.id));
  const failures = await runsOfOneFailure(query, [...new Set([...live, ...restarted.keys()])]);
  const repairs = new Map<string, RunRepair>();
  const repair = (ids: Iterable<string>, by: RunRepair): void => {
    for (const id of ids) if (!live.has(id)) repairs.set(id, by);
  };
  // The last one set stands.
  for (const [of, restart] of restarted)
    repair(failures.get(of) ?? [], { by: 'restart', of, restart });
  for (const runId of live) repair(failures.get(runId) ?? [], { by: 'run', runId });
  for (const [of, restart] of restarted) repair([of], { by: 'restart', of, restart });
  return repairs;
}

/** The run a store creates, as far as its creation metadata reads it. */
interface NewRun {
  parent_run_id?: string;
  adopted_from_run_id?: string;
  metadata?: Record<string, unknown>;
}

/**
 * The metadata run `run` is created with. The store alone says which timer a run works for, so a
 * caller's own value is replaced; an undefined one is not stored.
 */
export async function newRunMetadata(
  query: TransactionQuery,
  run: NewRun
): Promise<Record<string, unknown>> {
  return {
    ...initialRunMetadata(run.metadata, run.parent_run_id),
    [RUN_TIMER_METADATA_KEY]: await timerOfNewRun(query, run),
  };
}

/**
 * The timer a run being created works for (`RUN_TIMER_METADATA_KEY`), or undefined for none: the
 * timer whose tick started it, or the one of the run it restarts or supersedes. A sub-run is its
 * parent's work, and a run that adopts another is work of its own.
 */
async function timerOfNewRun(query: TransactionQuery, run: NewRun): Promise<RunTimer | undefined> {
  if (run.parent_run_id !== undefined) return undefined;
  const origin = readResourceStartOrigin(run.metadata);
  const cause = origin && (await receiptCause(query, origin.receiptId));
  if (origin && cause?.kind === 'timer')
    return { sourceInstanceId: cause.sourceInstanceId, bindingId: origin.bindingId };
  if (cause?.kind === 'restart') return timerOfRun(query, cause.runId);
  return run.adopted_from_run_id !== undefined &&
    readContinuationMode(run.metadata) === CONTINUATION_MODES.supersede
    ? timerOfRun(query, run.adopted_from_run_id)
    : undefined;
}

async function receiptCause(query: TransactionQuery, id: string): Promise<StartCause | null> {
  const { rows } = await query<{ source_instance_id: string; source_actor: unknown }>(
    'SELECT source_instance_id, source_actor FROM remote_agent_start_receipts WHERE id = $1',
    [id]
  );
  const [row] = rows;
  return row === undefined
    ? null
    : storedStartCause({
        id,
        sourceInstanceId: row.source_instance_id,
        sourceActor: row.source_actor,
      });
}

async function timerOfRun(query: TransactionQuery, id: string): Promise<RunTimer | undefined> {
  const { rows } = await query<{ metadata: unknown }>(
    'SELECT metadata FROM remote_agent_workflow_runs WHERE id = $1',
    [id]
  );
  const [row] = rows;
  return row && readRunTimer(normalizeMetadata(row.metadata, { workflowRunId: id }));
}
