/**
 * Reads and baseline writes for the item tracker, the destination that shows an item's
 * runs on the tracker the item came from. Its ledger is `attention_notice_sent` rows with
 * the tracker's destination id. A status row, `started:<n>` or `terminal:<n>`, records
 * that the status comment showed a run live or ended after its `n`th resume. A `result`
 * row records the item's final result as posted, and a `question:`, `ask:` or `ruling:`
 * row a comment posted once.
 *
 * A status row names the end it showed rather than relying on its place in the ledger: a
 * row recorded after a resume that committed while its write was in flight still names
 * the end before that resume, so the run stays owed until its current state is shown.
 *
 * The ledger is the only record of what was shown. A run the tracker is finished with is marked
 * (`settleTrackerRuns`), so a pass reads live and newly ended runs alone. Each destination also has one row in
 * `remote_agent_item_tracker_destinations`: it exists once the destination's activation
 * baseline is committed, and it names the process running the destination's pass. The
 * tracker runs in the server and in CLI processes, and one pass per destination at a time
 * keeps two of them from posting a comment twice or editing the status out of order.
 */
import {
  currentProcessOwner,
  isOwnerProvablyGone,
  isSameOwner,
  parseProcessOwner,
  ProcessOwnerRecordError,
  type ProcessOwner,
} from '@archon/paths/process-owner';
import {
  OWED_START_BINDING_STATUSES,
  RUN_ENDED_SOURCE_ACTOR,
  RUN_FAILED_SOURCE_ACTOR,
} from '@archon/workflows/schemas/resource-start';
import { TERMINAL_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import type { IDatabase } from './adapters/types';
import { getDatabase, getDialect, pool } from './connection';
import { endedLongAgo, endedRun, settleEndsSql, SETTLE_LIMIT, unsettledEnd } from './settled-ends';
import { toIsoTimestamp } from './timestamps';
import { hasAnyAttentionNotice, insertWorkflowEvent } from './workflow-events';
import { sqlInList } from './sql-in-list';
import { liveRunCondition, seekEach } from './workflow-run-reads';

const TRACKER_DESTINATION = 'tracker:';

/** The ledger's destination id for a tracked project. */
export function itemTrackerDestinationId(projectKey: string): string {
  return `${TRACKER_DESTINATION}${projectKey}`;
}

/** SQL true when the ledger destination `destination` is an item tracker. */
export const isItemTrackerDestination = (destination: string): string =>
  `${destination} LIKE '${TRACKER_DESTINATION}%'`;

export type TrackerStatus = 'started' | 'terminal';
export const TRACKER_RESULT_KEY = 'result';

/** The status row that shows a run live or ended after its `resumes`th resume. */
export function trackerStatusKey(status: TrackerStatus, resumes: number): string {
  return `${status}:${String(resumes)}`;
}

export interface TrackerCandidateRun {
  id: string;
  itemKey: string;
  terminal: boolean;
  /** How many times the run has resumed; the status row for its current state names it. */
  resumes: number;
  /** The status comment shows the run's current state. */
  shown: boolean;
  /** It ended long enough ago to be settled (`endedLongAgo`). */
  endedLongAgo: boolean;
}

const resumeCount = (run: string): string =>
  `(SELECT COUNT(*) FROM remote_agent_workflow_events v
     WHERE v.workflow_run_id = ${run} AND v.event_type = 'workflow_resumed')`;

/** SQL for "event `alias` is a row of the tracker destination in parameter `param`". */
function trackerEvent(alias: string, param: string): string {
  return `${alias}.event_type = 'attention_notice_sent'
    AND ${getDialect().jsonText(`${alias}.data`, 'destination')} = ${param}`;
}
const keyOf = (alias: string): string => getDialect().jsonText(`${alias}.data`, 'key');

/** SQL for "`destination` has a row on run `run` under `key`". */
const hasTrackerRow = (run: string, destination: string, key: string): string =>
  `EXISTS (SELECT 1 FROM remote_agent_workflow_events t
           WHERE t.workflow_run_id = ${run} AND ${trackerEvent('t', destination)} AND ${keyOf('t')} = ${key})`;

/** The index that holds only the runs the tracker is not finished with (`unsettledEnd`). */
const UNSETTLED_INDEX = 'idx_workflow_runs_tracker_unsettled';

/**
 * The runs on the items of `projectKey` that `destination` is not finished with: every run that
 * has not ended, and every ended run `settleTrackerRuns` has not marked, whether or not its status
 * comment is owed an update (`shown`).
 */
export async function listTrackerCandidateRuns(
  projectKey: string,
  destination: string
): Promise<TrackerCandidateRun[]> {
  const params: unknown[] = [projectKey, destination];
  const result = await pool.query<{
    id: string;
    item_key: string;
    terminal: number | boolean;
    resumes: number | string;
    ended_long_ago: number | boolean;
    shown: number | boolean;
  }>(
    `SELECT b.*, CASE WHEN ${hasTrackerRow(
      'b.id',
      '$2',
      `(CASE WHEN b.terminal = 1 THEN 'terminal:' ELSE 'started:' END) || CAST(b.resumes AS TEXT)`
    )} THEN 1 ELSE 0 END AS shown
       FROM (SELECT r.id, i.key AS item_key,
                    CASE WHEN ${endedRun(params, 'r')} THEN 1 ELSE 0 END AS terminal,
                    CASE WHEN ${endedLongAgo(params, 'r')} THEN 1 ELSE 0 END AS ended_long_ago,
                    ${resumeCount('r.id')} AS resumes
               FROM remote_agent_items i ${seekEach(
                 'remote_agent_workflow_runs',
                 'r',
                 `r.item_id = i.id AND ${unsettledEnd('r', 'tracker_settled_end')}`,
                 UNSETTLED_INDEX
               )}
              WHERE i.project_key = $1) b`,
    params
  );
  return result.rows.map(row => ({
    id: row.id,
    itemKey: row.item_key,
    terminal: Number(row.terminal) === 1,
    resumes: Number(row.resumes),
    shown: Number(row.shown) === 1,
    endedLongAgo: Number(row.ended_long_ago) === 1,
  }));
}

/**
 * Mark the ended `runs` that `destination` is finished with, so no later pass reads them: the
 * status comment shows the run's current end and its item is not among `owed`, every result owed,
 * one that waits for a live run included. The write checks the run's own facts again. The item's
 * need no second check: a result is owed anew only from a later status row, whose own run is not
 * marked while it is owed.
 */
export async function settleTrackerRuns(
  destination: string,
  runs: readonly TrackerCandidateRun[],
  owed: readonly TrackerResultOwed[]
): Promise<void> {
  const owing = new Set(owed.map(({ itemKey }) => itemKey));
  const done = runs.filter(run => run.endedLongAgo && run.shown && !owing.has(run.itemKey));
  if (done.length === 0) return;
  const params: unknown[] = [destination];
  const ids = done.slice(0, SETTLE_LIMIT).map(run => run.id);
  const shown = hasTrackerRow('r.id', '$1', `'terminal:' || CAST(${resumeCount('r.id')} AS TEXT)`);
  await pool.query(settleEndsSql(params, 'tracker_settled_end', ids, shown), params);
}

/** An item's final result not posted yet, with the run of its latest `terminal` row. */
export interface TrackerResultOwed {
  itemKey: string;
  runId: string;
  /** A run on the item is live, so the result waits for it. */
  waits: boolean;
}

/**
 * Items whose final result is owed, with the run of their latest `terminal` row: that row has
 * no `result` row after it. A run that resumes and is shown ending again gets a later `terminal`
 * row, so its result is owed again. Only an item with a run that is not settled can owe one
 * (`settleTrackerRuns`), so no other item is read. Every such item of `projectKey`, or only
 * `itemKey`: a keyed read is scoped to that one item and can still answer several rows when its
 * ended runs tie at the top. The ledger orders rows as they were recorded, not as runs ended, so
 * which run the result shows, and whether the work is over (no open ask, no next stage on its
 * way), the caller decides from the item's facts. The result stays owed until it is posted.
 */
export async function listTrackerResultsOwed(
  projectKey: string,
  destination: string,
  itemKey?: string
): Promise<TrackerResultOwed[]> {
  const params: unknown[] = [projectKey, destination];
  const byKey = itemKey === undefined ? '' : ` AND i.key = $${String(params.push(itemKey))}`;
  const order = 'COALESCE(t.event_order, 0)';
  const ended = `${keyOf('t')} LIKE 'terminal:%'`;
  const rowsOfRun = seekEach(
    'remote_agent_workflow_events',
    't',
    `t.workflow_run_id = r.id AND ${trackerEvent('t', '$2')}`
  );
  // `AS MATERIALIZED` finds each item's newest row once, where an inlined one is found again for
  // every row of the item.
  const result = await pool.query<{ item_key: string; run_id: string; waits: number }>(
    `WITH unsettled AS MATERIALIZED (
       SELECT i.id, i.key,
              (SELECT MAX(${order})
                 FROM remote_agent_workflow_runs r
                 ${rowsOfRun}
                WHERE r.item_id = i.id
                  AND (${ended} OR ${keyOf('t')} = '${TRACKER_RESULT_KEY}')) AS newest
         FROM remote_agent_items i
        WHERE i.project_key = $1${byKey}
          AND EXISTS (SELECT 1 FROM remote_agent_workflow_runs u${getDialect().indexedBy(UNSETTLED_INDEX)}
                       WHERE u.item_id = i.id AND ${unsettledEnd('u', 'tracker_settled_end')})
     )
     SELECT i.key AS item_key, t.workflow_run_id AS run_id,
            CASE WHEN EXISTS (SELECT 1 FROM remote_agent_workflow_runs live
              WHERE live.item_id = i.id AND ${liveRunCondition('live')}) THEN 1 ELSE 0 END AS waits
       FROM unsettled i
       ${seekEach('remote_agent_workflow_runs', 'r', 'r.item_id = i.id')}
       ${rowsOfRun}
      WHERE ${ended} AND ${order} = i.newest`,
    params
  );
  return result.rows.map(row => ({
    itemKey: row.item_key,
    runId: row.run_id,
    waits: row.waits === 1,
  }));
}

/** A tracker ledger row to write: the run it is recorded on and its key. */
export interface TrackerRow {
  runId: string;
  key: string;
}

const ASK_KEY = 'ask:';
const RULING_KEY = 'ruling:';
export const trackerAskKey = (askId: string): string => `${ASK_KEY}${askId}`;
export const trackerRulingKey = (rulingId: string): string => `${RULING_KEY}${rulingId}`;

/** SQL for "a row for the tracker `destination` ($2) on run `run` under key `key`". */
function trackerRowSql(run: string, key: string): string {
  return `SELECT 1 FROM remote_agent_workflow_events e WHERE CAST(e.workflow_run_id AS TEXT) = CAST(${run} AS TEXT)
    AND ${trackerEvent('e', '$2')} AND ${keyOf('e')} = ${key}`;
}

const OPEN_ASKS = `SELECT a.id, a.run_id, a.item_id FROM remote_agent_item_asks a
  JOIN remote_agent_items i ON i.id = a.item_id
  WHERE i.project_key = $1 AND a.closed_as IS NULL`;

// A ruling is posted once its item has a run: its row is kept on one of the item's runs.
const STANDING_RULINGS = `SELECT g.id, g.item_id,
    (SELECT r.id FROM remote_agent_workflow_runs r WHERE r.item_id = g.item_id
      ORDER BY r.started_at, r.id LIMIT 1) AS run_id
  FROM remote_agent_item_rulings g JOIN remote_agent_items i ON i.id = g.item_id
  WHERE i.project_key = $1 AND g.withdraws IS NULL
    AND NOT EXISTS (SELECT 1 FROM remote_agent_item_rulings w WHERE w.withdraws = g.id)
    AND EXISTS (SELECT 1 FROM remote_agent_workflow_runs r WHERE r.item_id = g.item_id)`;

/**
 * Keys of the items of `projectKey` with an open ask or a standing ruling that
 * `destination` has not recorded a comment for. A ruling counts once its item has a run.
 */
export async function listTrackerItemsOwingComments(
  projectKey: string,
  destination: string
): Promise<string[]> {
  const result = await pool.query<{ key: string }>(
    `SELECT DISTINCT i.key FROM remote_agent_items i WHERE i.id IN (
       SELECT o.item_id FROM (${OPEN_ASKS}) o
        WHERE NOT EXISTS (${trackerRowSql('o.run_id', `'${ASK_KEY}' || o.id`)})
       UNION
       SELECT g.item_id FROM (${STANDING_RULINGS}) g
        WHERE NOT EXISTS (SELECT 1 FROM remote_agent_workflow_runs gr WHERE gr.item_id = g.item_id
          AND EXISTS (${trackerRowSql('gr.id', `'${RULING_KEY}' || g.id`)})))`,
    [projectKey, destination]
  );
  return result.rows.map(row => row.key);
}

/**
 * True when the end of one of `runIds` started a next stage that has no run yet: a run-ended
 * or run-failed binding matched it and its start is still owed (waiting to be prepared or
 * being prepared), or its start waits in the resource queue. Admission creates the run in the
 * same write that ends both states.
 */
export async function runEndStageOwed(runIds: readonly string[]): Promise<boolean> {
  if (runIds.length === 0) return false;
  const params: unknown[] = [];
  const delivered = sqlInList(params, runIds);
  const owed = sqlInList(params, OWED_START_BINDING_STATUSES);
  const result = await pool.query<{ source_actor: string | null }>(
    `SELECT r.source_actor FROM remote_agent_start_receipts r
      WHERE r.outcome = 'matched' AND r.delivery_id IN (${delivered})
        AND (EXISTS (SELECT 1 FROM remote_agent_start_receipt_bindings b WHERE b.receipt_id = r.id
              AND b.preparation_status IN (${owed}))
          OR EXISTS (SELECT 1 FROM remote_agent_resource_start_requests q WHERE q.receipt_id = r.id
              AND q.status = 'queued'))`,
    params
  );
  return result.rows.some(row => {
    if (row.source_actor === null) return false;
    const actor = JSON.parse(row.source_actor) as { source?: unknown } | null;
    return actor?.source === RUN_ENDED_SOURCE_ACTOR || actor?.source === RUN_FAILED_SOURCE_ACTOR;
  });
}

/** The rows `destination` recorded on `runIds`. */
export async function listTrackerLedger(
  runIds: readonly string[],
  destination: string
): Promise<TrackerRow[]> {
  if (runIds.length === 0) return [];
  const params: unknown[] = [destination];
  const result = await pool.query<{ workflow_run_id: string; key: string }>(
    `SELECT e.workflow_run_id, ${keyOf('e')} AS key FROM remote_agent_workflow_events e
      WHERE ${trackerEvent('e', '$1')} AND e.workflow_run_id IN (${sqlInList(params, runIds)})`,
    params
  );
  return result.rows.map(row => ({ runId: row.workflow_run_id, key: row.key }));
}

/**
 * Record what the items of `projectKey` already hold as shown to `destination`, so
 * turning the tracker on writes nothing for it: every ended run's end and result, open
 * ask and standing ruling, and the caller's `rows` (the open pauses, which only the
 * caller can read). Runs inside the caller's transaction.
 */
export async function recordTrackerBaseline(
  projectKey: string,
  destination: string,
  query: IDatabase['query'],
  rows: readonly TrackerRow[] = []
): Promise<void> {
  const endedParams: unknown[] = [projectKey];
  const ended = await query<{ id: string; resumes: number | string }>(
    `SELECT r.id, ${resumeCount('r.id')} AS resumes
       FROM remote_agent_workflow_runs r JOIN remote_agent_items i ON i.id = r.item_id
      WHERE i.project_key = $1 AND r.status IN (${sqlInList(endedParams, TERMINAL_WORKFLOW_STATUSES)})`,
    endedParams
  );
  const asks = await query<{ id: string; run_id: string }>(OPEN_ASKS, [projectKey]);
  const rulings = await query<{ id: string; run_id: string }>(STANDING_RULINGS, [projectKey]);
  const baseline: TrackerRow[] = [
    ...ended.rows.map(run => ({
      runId: run.id,
      key: trackerStatusKey('terminal', Number(run.resumes)),
    })),
    // After every `terminal` row, so no item's result is owed.
    ...ended.rows.map(run => ({ runId: run.id, key: TRACKER_RESULT_KEY })),
    ...asks.rows.map(ask => ({ runId: ask.run_id, key: trackerAskKey(ask.id) })),
    ...rulings.rows.map(ruling => ({ runId: ruling.run_id, key: trackerRulingKey(ruling.id) })),
    ...rows,
  ];
  for (const row of baseline)
    await insertWorkflowEvent(query, {
      workflow_run_id: row.runId,
      event_type: 'attention_notice_sent',
      data: { destination, key: row.key, baseline: true },
    });
}

/**
 * Activate `destination` once: record its row and, unless the ledger already has rows for
 * it (a destination a binary from before the row turned on), its baseline, in one
 * transaction. The primary key settles two processes activating at once, so only one
 * baselines. `openPauses` reads the pauses to baseline; it runs only when the destination
 * has no row yet.
 */
export async function activateTrackerDestination(
  projectKey: string,
  destination: string,
  openPauses: () => Promise<readonly TrackerRow[]>
): Promise<void> {
  const existing = await pool.query(
    'SELECT 1 FROM remote_agent_item_tracker_destinations WHERE destination = $1',
    [destination]
  );
  if (existing.rows.length > 0) return;
  const pauses = await openPauses();
  await getDatabase().withTransaction(async query => {
    const inserted = await query(
      `INSERT INTO remote_agent_item_tracker_destinations (destination) VALUES ($1)
         ON CONFLICT (destination) DO NOTHING RETURNING destination`,
      [destination]
    );
    if (inserted.rows.length > 0 && !(await hasAnyAttentionNotice(destination, query)))
      await recordTrackerBaseline(projectKey, destination, query, pauses);
  });
}

export type TrackerPassClaim =
  { claimed: true } | { claimed: false; heldBy: ProcessOwner; since: string };

interface TrackerPassRow {
  /** The process running the pass and when it took it; absent when no pass runs. */
  holder?: { owner: ProcessOwner; since: string };
  /** Another process asked the holder for one more pass. */
  requested: boolean;
}

const passHolderSource = (destination: string): string =>
  `remote_agent_item_tracker_destinations(${destination})`;

/**
 * Lock the destination's row for the rest of the transaction and read its pass holder;
 * undefined when the destination has not been activated.
 */
async function lockTrackerPass(
  query: IDatabase['query'],
  destination: string
): Promise<TrackerPassRow | undefined> {
  // A no-op write takes SQLite's writer lock and PostgreSQL's row lock before the read.
  await query(
    'UPDATE remote_agent_item_tracker_destinations SET destination = destination WHERE destination = $1',
    [destination]
  );
  const result = await query<{
    pass_owner_host: string | null;
    pass_owner_pid: number | null;
    pass_owner_instance: string | null;
    pass_started_at: string | Date | null;
    pass_requested: number | string;
  }>(
    `SELECT pass_owner_host, pass_owner_pid, pass_owner_instance, pass_started_at, pass_requested
       FROM remote_agent_item_tracker_destinations WHERE destination = $1`,
    [destination]
  );
  const row = result.rows[0];
  if (!row) return undefined;
  const requested = Number(row.pass_requested) === 1;
  if (
    row.pass_owner_host === null &&
    row.pass_owner_pid === null &&
    row.pass_owner_instance === null
  )
    return { requested };
  const owner = parseProcessOwner(
    { host: row.pass_owner_host, pid: row.pass_owner_pid, instance: row.pass_owner_instance },
    passHolderSource(destination)
  );
  return {
    holder: { owner, since: toIsoTimestamp(row.pass_started_at ?? '') },
    requested,
  };
}

async function clearTrackerPass(query: IDatabase['query'], destination: string): Promise<void> {
  await query(
    `UPDATE remote_agent_item_tracker_destinations
        SET pass_owner_host = NULL, pass_owner_pid = NULL, pass_owner_instance = NULL,
            pass_started_at = NULL
      WHERE destination = $1`,
    [destination]
  );
}

/**
 * Take `destination`'s pass for `owner` when no live process holds it. A holder is taken
 * over only when this host proves it gone. When the pass is held and `request` is set, the
 * holder is asked to run one more pass before it lets go, so what this caller saw changed
 * is shown even though the caller does not come back.
 */
export async function claimTrackerPass(
  destination: string,
  owner: ProcessOwner,
  request: boolean
): Promise<TrackerPassClaim> {
  return getDatabase().withTransaction(async query => {
    const row = await lockTrackerPass(query, destination);
    if (!row) throw new Error(`Item tracker destination ${destination} has not been activated`);
    const { holder } = row;
    if (holder && !isSameOwner(holder.owner, owner) && !isOwnerProvablyGone(holder.owner)) {
      if (request)
        await query(
          'UPDATE remote_agent_item_tracker_destinations SET pass_requested = 1 WHERE destination = $1',
          [destination]
        );
      return { claimed: false, heldBy: holder.owner, since: holder.since };
    }
    await query(
      `UPDATE remote_agent_item_tracker_destinations
          SET pass_owner_host = $2, pass_owner_pid = $3, pass_owner_instance = $4,
              pass_started_at = $5, pass_requested = 0
        WHERE destination = $1`,
      [destination, owner.host, owner.pid, owner.instance, new Date().toISOString()]
    );
    return { claimed: true };
  });
}

/**
 * End `owner`'s pass: `again` when another process asked for one more pass meanwhile (the
 * request is consumed and the pass stays held), otherwise the pass is let go.
 */
export async function finishTrackerPass(
  destination: string,
  owner: ProcessOwner
): Promise<'again' | 'released'> {
  return getDatabase().withTransaction(async query => {
    const row = await lockTrackerPass(query, destination);
    if (!row?.holder || !isSameOwner(row.holder.owner, owner)) return 'released';
    if (row.requested) {
      await query(
        'UPDATE remote_agent_item_tracker_destinations SET pass_requested = 0 WHERE destination = $1',
        [destination]
      );
      return 'again';
    }
    await clearTrackerPass(query, destination);
    return 'released';
  });
}

/** Let go of `owner`'s pass after it failed; a request for one more pass stays for the next. */
export async function abandonTrackerPass(destination: string, owner: ProcessOwner): Promise<void> {
  await getDatabase().withTransaction(async query => {
    const holder = (await lockTrackerPass(query, destination))?.holder;
    if (holder && isSameOwner(holder.owner, owner)) await clearTrackerPass(query, destination);
  });
}

/**
 * Explicit operator release of `destination`'s pass, for a holder this host cannot prove
 * gone, such as one on another host. Refuses a same-host holder that is still running. A
 * holder on another host cannot be probed, so the operator must confirm it stopped first:
 * if it is still running, its pass overlaps the next. A holder whose record does not parse
 * has no owner to probe, so the release stands.
 */
export async function releaseTrackerPass(
  destination: string
): Promise<'released' | 'not_held' | 'owner_running'> {
  return getDatabase().withTransaction(async query => {
    let holder: TrackerPassRow['holder'];
    try {
      holder = (await lockTrackerPass(query, destination))?.holder;
    } catch (error) {
      if (!(error instanceof ProcessOwnerRecordError)) throw error;
      await clearTrackerPass(query, destination);
      return 'released';
    }
    if (!holder) return 'not_held';
    if (holder.owner.host === currentProcessOwner.host && !isOwnerProvablyGone(holder.owner))
      return 'owner_running';
    await clearTrackerPass(query, destination);
    return 'released';
  });
}
