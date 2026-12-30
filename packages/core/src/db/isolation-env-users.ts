/**
 * The checkout lease's holder read on the database (see checkout-lease.ts in
 * @archon/isolation): a run that can still claim the checkout, a start a run's end handed
 * it that has not been admitted yet, or an ended run's open asks or waits that will hand
 * it to the start that follows them. All of them come from one statement
 * (readCheckoutHolders), because ownership moves between them in single transactions: a
 * run's completion records its hand-off, closing the last ask or meeting a wait writes
 * the start it hands the checkout to, and admission turns a queued request into a pending
 * run. Separate reads, in any order, can miss one of those moves and see a held checkout
 * as free.
 *
 * Two policies read who holds a checkout. Removal (readCheckoutHolders) takes the checkout
 * away, so a failed run that could still resume, a promised start and open asks all hold it.
 * A start (readStartHolders) only keeps two runs from working there at once, so just the
 * admitted runs that have not ended hold it: counting a failed run would stop `--branch` from
 * reusing its worktree.
 */
import type { CheckoutPath } from '@archon/workflows/checkout-keys';
import type { StoredCheckoutPath } from '@archon/workflows/store';
import { checkoutHolderIds } from '@archon/workflows/checkout-rule';
import { readableLaunch } from './unreadable-queue';
import { readReusableCheckouts } from './reusable-checkouts';
import {
  OWED_START_BINDING_STATUSES,
  resourceStartRequestStatusSchema,
  startBindingPreparationStatusSchema,
} from '@archon/workflows/schemas/resource-start';
import { ISOLATION_ENV_ID_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import {
  RESUMABLE_WORKFLOW_STATUSES,
  TERMINAL_WORKFLOW_STATUSES,
  type WorkflowRunStatus,
} from '@archon/workflows/schemas/workflow-run';
import type { z } from 'zod';
import {
  handoffHolder,
  runHolder,
  type CheckoutHolder,
  type FailedRunRelease,
  type WaitingHandoff,
} from '@archon/isolation/types';
import { getDatabaseType, getDialect, pool } from './connection';
import type { TransactionQuery } from './resource-slots';
import { occupyingRunsSql } from './workflow-run-reads';
import { readWorkflowRunStatus } from './workflow-run-status';
import { sqlInList } from './sql-in-list';

/**
 * `path` in JSON column `column`, spelled as the holder indexes spell it, which is what lets
 * either database use them. SQLite keeps JSON as TEXT, so a malformed row reads as NULL there.
 */
function indexedJson(column: string, path: string): string {
  const text = getDialect().jsonText(column, path);
  return getDatabaseType() === 'postgresql'
    ? text
    : `CASE WHEN json_valid(${column}) THEN ${text} END`;
}

/**
 * Tests a value for membership in `ids`, a SELECT of one run id column, through the value's
 * index. PostgreSQL overestimates the rows of an IN subquery over `attached` and then scans the
 * whole table; it plans an array as a few index probes.
 */
function inRunIds(ids: string): string {
  return getDatabaseType() === 'postgresql' ? `= ANY(ARRAY(${ids}))` : `IN (${ids})`;
}

/**
 * Joins to each row before it the runs, as `run`, whose `column` is that row's `value`, as one
 * index lookup per row. Left to choose, PostgreSQL scans every run when one conversation or
 * path holds most of the history, even for a quiet checkout: an equality with an unknown value
 * gets the column's average, where a range gets a small fixed share, and OFFSET keeps the
 * subquery from being reordered. SQLite keeps a CROSS JOIN's order.
 */
function joinRuns(run: string, column: string, value: string, and = ''): string {
  const runs = `remote_agent_workflow_runs ${run}`;
  return getDatabaseType() === 'postgresql'
    ? `CROSS JOIN LATERAL (SELECT * FROM ${runs}
         WHERE ${column} BETWEEN ${value} AND ${value} ${and} OFFSET 0) ${run}`
    : `CROSS JOIN ${runs} ON ${column} = +${value} ${and}`;
}

/**
 * The `attached` ids as an `indexedJson` value holds them. SQLite's unary plus drops the id
 * column's TEXT affinity; an expression index has none, and a mismatch leaves it unused.
 */
function attachedIdTexts(): string {
  return `SELECT ${getDatabaseType() === 'postgresql' ? 'id::text' : '+id'} FROM attached`;
}

/** `$1`, the environment id, as its UUID columns hold it: casting the column loses its index. */
function envIdParam(): string {
  return getDatabaseType() === 'postgresql' ? '$1::text::uuid' : '$1';
}

/**
 * CTEs of run ids. `attached` is every run, of any status, attached to environment `$1`
 * through its metadata, its creation proof, its conversation, or a same-codebase checkout
 * path. Each channel is its own indexed lookup (an OR over them reads every run), so the cost
 * follows the checkout's own runs and not the install's history. `claimants` adds the runs
 * started on a hand-off from one of them.
 */
function checkoutRunsCtes(): string {
  const byConversation = joinRuns('r', 'r.conversation_id', 'c.id');
  const sameCodebase = 'AND r.codebase_id = e.codebase_id';
  const byPath = joinRuns('r', 'r.working_path', 'e.working_path', sameCodebase);
  return `attached AS (
       SELECT r.id FROM remote_agent_workflow_runs r
        WHERE ${indexedJson('r.metadata', ISOLATION_ENV_ID_METADATA_KEY)} = $1
       UNION SELECT r.id FROM remote_agent_workflow_runs r
        WHERE ${indexedJson('r.metadata', 'owned_worktree.envId')} = $1
       UNION SELECT r.id FROM remote_agent_conversations c ${byConversation}
        WHERE c.isolation_env_id = ${envIdParam()}
       UNION SELECT r.id FROM remote_agent_isolation_environments e ${byPath}
        WHERE e.id = ${envIdParam()}),
     claimants AS (
       SELECT id FROM attached
       UNION ALL SELECT n.id FROM remote_agent_workflow_runs n
        WHERE ${indexedJson('n.metadata', 'checkout_handoff.runId')} ${inRunIds(attachedIdTexts())})`;
}

/**
 * Whether a live conversation works in environment `envId`: the drain gave it the checkout of
 * a start that named it (`prepareAdmittedResourceSubmission`). Such a checkout is the
 * conversation's, not its run's, so neither a run's completion nor the on-remote sweep
 * removes it; conversation cleanup and the merged and stale sweeps still do.
 */
export async function isConversationCheckout(envId: string): Promise<boolean> {
  const result = await pool.query<{ one: number }>(
    `SELECT 1 AS one FROM remote_agent_conversations
      WHERE isolation_env_id = ${envIdParam()} AND deleted_at IS NULL LIMIT 1`,
    [envId]
  );
  return result.rows.length > 0;
}

/**
 * A run releases its environment unconditionally only once it can never claim it
 * again: terminal AND not resumable. Derived rather than hand-listed so a new
 * resumable status keeps its pin automatically.
 */
const UNCLAIMABLE_WORKFLOW_STATUSES = TERMINAL_WORKFLOW_STATUSES.filter(
  status => !RESUMABLE_WORKFLOW_STATUSES.includes(status)
);

/**
 * Terminal but resumable ('failed'). Such a run pins its environment until a
 * cleanup sweep settles its outcome (see FailedRunRelease). A paused run is
 * resumable but not terminal, so it always pins.
 */
export const SETTLEABLE_WORKFLOW_STATUSES = TERMINAL_WORKFLOW_STATUSES.filter(status =>
  RESUMABLE_WORKFLOW_STATUSES.includes(status)
);

/**
 * SELECT of the newest workflow run that still owns environment `$1` (columns `id`,
 * `status`), pushing its other parameters onto `params`. Historical conversation rows
 * are data, not locks: every CLI-launched run leaves one behind, so counting
 * references pinned every environment forever (#2868).
 *
 * "Owns" means the run can still act on the estate: it is running, pending or
 * paused, or it failed and remains resumable, or a run hold keeps it because its
 * host commands may still run there. With `release`, a failed run whose outcome
 * the caller has settled no longer owns it unless held; every other claimable run
 * still does, whatever else shares the environment.
 *
 * Run metadata, conversation links, and same-codebase checkout paths all pin
 * estate. Creation proof governs deletion, while any claimable user blocks it.
 * A run started on a hand-off (`checkout_handoff`) from a run that owns the
 * environment owns it too: between admission and the lane's layout it records no
 * environment of its own yet.
 */
function liveRunOwnerSql(
  params: unknown[],
  release?: FailedRunRelease,
  excludeRunId?: string
): string {
  const postgres = getDatabaseType() === 'postgresql';
  const dialect = getDialect();
  // Placeholders follow the status lists' lengths so a new status extends an IN
  // list without a hand-edited parameter position.
  const unclaimable = sqlInList(params, UNCLAIMABLE_WORKFLOW_STATUSES);
  let releaseFilter = '';
  if (release) {
    const settleable = sqlInList(params, SETTLEABLE_WORKFLOW_STATUSES);
    if (release.kind === 'settled') {
      releaseFilter = `AND r.status NOT IN (${settleable})`;
    } else {
      // The run's own clock: a failed run's completed_at is when it failed. SQLite's
      // datetime() normalizes either stored text format; a NULL or unparseable time
      // keeps the lock.
      const coalesced = 'COALESCE(r.completed_at, r.last_activity_at, r.started_at)';
      const lastActive = postgres ? coalesced : `datetime(${coalesced})`;
      params.push(release.staleDays);
      const threshold = dialect.nowMinusDays(params.length);
      releaseFilter = `AND (r.status NOT IN (${settleable}) OR ${lastActive} IS NULL OR ${lastActive} >= ${threshold})`;
    }
  }
  const exclusion =
    excludeRunId === undefined
      ? ''
      : `AND ${postgres ? 'r.id::text' : 'r.id'} <> $${String(params.push(excludeRunId))}`;
  // A run hold keeps an ended run's checkout whatever its status: its commands may still run.
  return `${claimantRunsSql('r.id, r.status')}
       AND ((r.status NOT IN (${unclaimable}) ${releaseFilter})
            OR EXISTS (SELECT 1 FROM remote_agent_run_holds rh WHERE rh.run_id = r.id))
       ${exclusion}
     ORDER BY r.started_at DESC, r.id
     LIMIT 1`;
}

/** SELECT of the `claimants` runs, as `r`, for a policy to append which of them hold. */
function claimantRunsSql(columns: string, join = ''): string {
  return `SELECT ${columns}
     FROM remote_agent_workflow_runs r ${join}
     WHERE r.id ${inRunIds('SELECT id FROM claimants')}`;
}

/**
 * The start policy's statement: every live run, then every ended run a run hold keeps
 * (`occupyingRunsSql`), oldest first. `checkoutHolderIds` picks those at a path, because SQL
 * cannot tell that two spellings name one checkout (`pathCheckout`). The launch is read only of
 * a run that records no path yet: it says where that run will work.
 */
export const startHoldersSql = (): string =>
  occupyingRunsSql(
    'r',
    (held, from) => `SELECT r.id AS id, r.status, r.working_path, ${held} AS held,
            CASE WHEN r.working_path IS NULL THEN q.launch END AS launch, q.id AS request_id,
            r.started_at AS started_at
       FROM ${from}
       LEFT JOIN remote_agent_resource_start_requests q ON q.id = r.id AND q.status = 'admitted'`,
    'started_at, id'
  );

/**
 * The runs that hold the checkout `at` against a start (`checkoutHolderIds`), oldest first.
 * Read under `lockAdmission`, in the transaction that moves the starting run.
 */
export async function readStartHolders(
  query: TransactionQuery,
  at: CheckoutPath
): Promise<string[]> {
  const { rows } = await query<{
    id: string;
    status: string;
    working_path: string | null;
    held: boolean | number;
    launch: unknown;
    request_id: string | null;
  }>(startHoldersSql());
  const candidates = rows.map(row => ({
    id: String(row.id),
    status: readWorkflowRunStatus(String(row.id), row.status),
    working_path: row.working_path,
    held: Boolean(row.held),
    admitted: row.request_id !== null,
    launch: (row.launch !== null && readableLaunch(row.launch)) || undefined,
  }));
  const reusable = candidates.some(run => run.launch) ? await readReusableCheckouts(query) : [];
  return checkoutHolderIds(at, candidates, reusable);
}

/**
 * The checkout paths held for live work (`ICheckoutPathStore`), read without a lock: each live
 * run's recorded path, else its admitted launch's directory, and each active worktree record.
 */
export async function listCheckoutPaths(): Promise<StoredCheckoutPath[]> {
  const runs = await pool.query<{ working_path: string | null; launch: unknown }>(
    startHoldersSql()
  );
  const worktrees = await pool.query<{ working_path: string }>(
    "SELECT DISTINCT working_path FROM remote_agent_isolation_environments WHERE status = 'active'"
  );
  const paths = new Map(worktrees.rows.map(row => [row.working_path, true]));
  for (const row of runs.rows) {
    const path =
      row.working_path ??
      ((row.launch !== null && readableLaunch(row.launch)) || undefined)?.execution.cwd;
    if (path !== undefined && !paths.has(path)) paths.set(path, false);
  }
  return [...paths].map(([path, worktree]) => ({ path, worktree }));
}

const PREPARED_BINDING_STATUS = startBindingPreparationStatusSchema.enum.complete;
const QUEUED_REQUEST_STATUS: z.infer<typeof resourceStartRequestStatusSchema> = 'queued';

/**
 * SELECT of the oldest start handed the checkout of a run that owns environment `$1`,
 * while that start still waits: its binding's start is still owed, or it is prepared and its
 * start request is queued. The protection follows that recorded state, never its age. A
 * rejected or unmatched binding, and a skipped or withdrawn request, stop counting; an
 * admitted request's run counts through liveRunOwnerSql instead.
 */
function waitingHandoffSql(params: unknown[]): string {
  const postgres = getDatabaseType() === 'postgresql';
  // checkout_from is TEXT on both dialects; Postgres casts it before reading a key.
  const fromRunId = indexedJson(postgres ? '(b.checkout_from::jsonb)' : 'b.checkout_from', 'runId');
  const [prepared, queued] = [
    sqlInList(params, [PREPARED_BINDING_STATUS]),
    sqlInList(params, [QUEUED_REQUEST_STATUS]),
  ];
  const owed = sqlInList(params, OWED_START_BINDING_STATUSES);
  return `SELECT b.receipt_id, b.binding_id, ${fromRunId} AS from_run_id, q.id AS request_id, b.start_id
     FROM remote_agent_start_receipt_bindings b
     LEFT JOIN remote_agent_resource_start_requests q
       ON b.preparation_status = ${prepared} AND q.receipt_id = b.receipt_id
         AND q.binding_id = b.binding_id AND q.status = ${queued}
     WHERE ${fromRunId} ${inRunIds(attachedIdTexts())}
       AND (b.preparation_status IN (${owed}) OR q.id IS NOT NULL)
     ORDER BY b.created_at, b.receipt_id, b.binding_id
     LIMIT 1`;
}

/**
 * SELECT of the newest run whose recorded `asks_checkout` worktree is environment `$1`'s
 * checkout while it still has an open ask or wait, with what it waits for. Settling the
 * last ask or meeting a wait writes the start's binding in the same transaction, which
 * waitingHandoffSql reads from then on. A refused record names no worktree, and a
 * replaced ask is closed, so neither holds.
 */
function openAsksHoldSql(): string {
  const postgres = getDatabaseType() === 'postgresql';
  const runId = postgres ? 'a.id::text' : 'a.id';
  // OFFSET keeps PostgreSQL probing by run id; without it, it may hash every open row instead.
  const open = (table: string) =>
    `EXISTS (SELECT 1 FROM ${table} o WHERE o.run_id = ${runId} AND o.closed_as IS NULL LIMIT 1 OFFSET 0)`;
  const askedWorktree = indexedJson('a.metadata', 'asks_checkout.worktree');
  const sameCodebase = 'AND a.codebase_id = e.codebase_id';
  const asking = joinRuns('a', askedWorktree, 'e.working_path', sameCodebase);
  return `SELECT a.id AS asking_run_id, i.key AS asking_item_key,
       CASE WHEN ${open('remote_agent_item_asks')} THEN 'asks' ELSE 'waits' END AS held_by
     FROM remote_agent_isolation_environments e
     ${asking}
     JOIN remote_agent_items i ON i.id = a.item_id
     WHERE e.id = ${envIdParam()}
       AND (${open('remote_agent_item_asks')} OR ${open('remote_agent_item_waits')})
     ORDER BY a.started_at DESC, a.id
     LIMIT 1`;
}

type OwnerRun = { id: string; status: WorkflowRunStatus };

/** Who holds a checkout, read in one statement. */
export interface CheckoutHolders {
  /** The newest run that holds it, else the start or asks it is promised to. */
  holder: CheckoutHolder | null;
  /** With `release`, the failed run that would hold it had the release not applied. */
  releasedRun: OwnerRun | null;
}

interface HolderReadOptions {
  /** A caller's settlement of a failed run. */
  release?: FailedRunRelease;
  /** Leaves out a run still deciding about its own checkout. */
  excludeRunId?: string;
}

/** The holder read's one statement (see readCheckoutHolders). */
export function checkoutHoldersQuery(
  envId: string,
  { release, excludeRunId }: HolderReadOptions = {}
): { sql: string; params: unknown[] } {
  const params: unknown[] = [envId];
  const owner = liveRunOwnerSql(params, undefined, excludeRunId);
  const released = release ? liveRunOwnerSql(params, release, excludeRunId) : undefined;
  const handoff = waitingHandoffSql(params);
  const sql = `WITH ${checkoutRunsCtes()}
     SELECT o.id AS owner_id, o.status AS owner_status,
       ${released ? 's.id' : 'NULL'} AS released_id, ${released ? 's.status' : 'NULL'} AS released_status,
       w.receipt_id, w.binding_id, w.from_run_id, w.request_id, w.start_id,
       k.asking_run_id, k.asking_item_key, k.held_by
     FROM (SELECT 1 AS one) base
     LEFT JOIN (${owner}) o ON 1 = 1
     ${released ? `LEFT JOIN (${released}) s ON 1 = 1` : ''}
     LEFT JOIN (${handoff}) w ON 1 = 1
     LEFT JOIN (${openAsksHoldSql()}) k ON 1 = 1`;
  return { sql, params };
}

/**
 * Who holds environment `envId`'s checkout, from one statement and so one snapshot (see
 * the module comment). Every arm is always read; a caller cannot ask for runs only.
 * `handoffOnly` reports as the holder only the start or asks the checkout is promised to,
 * even when a run also holds it.
 */
export async function readCheckoutHolders(
  envId: string,
  options: HolderReadOptions & { handoffOnly?: boolean } = {},
  query: TransactionQuery = (sql, params) => pool.query(sql, params)
): Promise<CheckoutHolders> {
  const { release, handoffOnly = false } = options;
  const { sql, params } = checkoutHoldersQuery(envId, options);
  const result = await query<{
    owner_id: string | null;
    owner_status: string | null;
    released_id: string | null;
    released_status: string | null;
    receipt_id: string | null;
    binding_id: string | null;
    from_run_id: string | null;
    request_id: string | null;
    start_id: string | null;
    asking_run_id: string | null;
    asking_item_key: string | null;
    held_by: 'asks' | 'waits' | null;
  }>(sql, params);
  const row = result.rows[0];
  const run = (id: string | null | undefined, status: string | null | undefined) =>
    // A row is present by its id alone: an empty or unknown status throws, never reads as no owner.
    id === null || id === undefined
      ? null
      : { id: String(id), status: readWorkflowRunStatus(String(id), status ?? '') };
  const newestOwner = run(row?.owner_id, row?.owner_status);
  // A release only drops settleable runs, so a newest owner it keeps is also the newest
  // owner left once it applies.
  const holdingRun = release ? run(row?.released_id, row?.released_status) : newestOwner;
  // A start already handed the checkout comes later in the same hand-off than the asks
  // or waits that lead to it, so it is the one reported.
  const handoffRow: WaitingHandoff | null =
    row?.receipt_id && row.binding_id && row.from_run_id
      ? toWaitingHandoff(row)
      : row?.asking_run_id && row.asking_item_key && row.held_by
        ? {
            waitingFor: row.held_by,
            fromRunId: String(row.asking_run_id),
            itemKey: String(row.asking_item_key),
          }
        : null;
  const promised = handoffRow ? handoffHolder(handoffRow) : null;
  return {
    holder: handoffOnly ? promised : holdingRun ? runHolder(holdingRun) : promised,
    releasedRun: holdingRun ? null : newestOwner,
  };
}

/**
 * Every run, of any project, that can still act on the checkout it records, newest first,
 * with that path. A caller that removes a directory tree whole (a project's clone) matches
 * the paths with the host's path rules (isPathInside), which SQL cannot do portably.
 */
export async function readClaimableRunPaths(): Promise<{ holder: CheckoutHolder; path: string }[]> {
  const params: unknown[] = [];
  const unclaimable = sqlInList(params, UNCLAIMABLE_WORKFLOW_STATUSES);
  const result = await pool.query<{ id: string; status: string; working_path: string }>(
    `SELECT id, status, working_path FROM remote_agent_workflow_runs
     WHERE working_path IS NOT NULL AND status NOT IN (${unclaimable})
     ORDER BY started_at DESC`,
    params
  );
  return result.rows.map(row => ({
    holder: runHolder({
      id: String(row.id),
      status: readWorkflowRunStatus(String(row.id), row.status),
    }),
    path: row.working_path,
  }));
}

/**
 * The project's runs that are not terminal, newest first, wherever they work: in a worktree,
 * in place in the project's checkout, or not yet started anywhere. Removing the project
 * would leave each of them running without one.
 */
export async function readLiveProjectRuns(codebaseId: string): Promise<CheckoutHolder[]> {
  const params: unknown[] = [codebaseId];
  const terminal = sqlInList(params, TERMINAL_WORKFLOW_STATUSES);
  const result = await pool.query<{ id: string; status: string }>(
    `SELECT id, status FROM remote_agent_workflow_runs
     WHERE codebase_id = $1 AND status NOT IN (${terminal})
     ORDER BY started_at DESC`,
    params
  );
  return result.rows.map(row =>
    runHolder({ id: String(row.id), status: readWorkflowRunStatus(String(row.id), row.status) })
  );
}

function toWaitingHandoff(row: {
  receipt_id: string | null;
  binding_id: string | null;
  from_run_id: string | null;
  request_id: string | null;
  start_id: string | null;
}): Extract<WaitingHandoff, { receiptId: string }> {
  const start = {
    receiptId: String(row.receipt_id),
    bindingId: String(row.binding_id),
    fromRunId: String(row.from_run_id),
  };
  return row.request_id === null
    ? { ...start, waitingFor: 'preparation', startId: row.start_id }
    : { ...start, waitingFor: 'capacity', requestId: String(row.request_id) };
}
