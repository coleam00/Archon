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
 */
import {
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
import { readWorkflowRunStatus } from './workflow-run-status';

/**
 * SQL true when run `run` (its conversation joined as `conversation`) is attached to
 * environment `$1`: through its metadata, its creation proof, its conversation, or a
 * same-codebase checkout path. It says nothing about the run's status.
 */
function runOwnsEnvSql(run: string, conversation: string): string {
  const postgres = getDatabaseType() === 'postgresql';
  const dialect = getDialect();
  // UUID identifiers must compare as text so $1 has one type across metadata,
  // conversation links, and environment associations.
  const conversationEnv = `${conversation}.isolation_env_id${postgres ? '::text' : ''}`;
  return `(${dialect.jsonText(`${run}.metadata`, ISOLATION_ENV_ID_METADATA_KEY)} = $1
    OR ${dialect.jsonText(`${run}.metadata`, 'owned_worktree.envId')} = $1
    OR ${conversationEnv} = $1
    OR EXISTS (SELECT 1 FROM remote_agent_isolation_environments e
      WHERE ${postgres ? 'e.id::text' : 'e.id'} = $1 AND e.codebase_id = ${run}.codebase_id AND e.working_path = ${run}.working_path))`;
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

/** Builds a statement's placeholders in `params`, whose `$1` is the environment id. */
function placeholders(params: unknown[], values: readonly unknown[]): string {
  return values.map(value => `$${String(params.push(value))}`).join(', ');
}

/**
 * SELECT of the newest workflow run that still owns environment `$1` (columns `id`,
 * `status`), pushing its other parameters onto `params`. Historical conversation rows
 * are data, not locks: every CLI-launched run leaves one behind, so counting
 * references pinned every environment forever (#2868).
 *
 * "Owns" means the run can still act on the estate: it is running, pending or
 * paused, or it failed and remains resumable. With `release`, a failed run whose
 * outcome the caller has settled no longer owns it; every other claimable run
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
  const unclaimable = placeholders(params, UNCLAIMABLE_WORKFLOW_STATUSES);
  let releaseFilter = '';
  if (release) {
    const settleable = placeholders(params, SETTLEABLE_WORKFLOW_STATUSES);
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
  return `SELECT r.id, r.status
     FROM remote_agent_workflow_runs r
     LEFT JOIN remote_agent_conversations c ON c.id = r.conversation_id
     WHERE (r.status NOT IN (${unclaimable}))
       ${releaseFilter}
       ${exclusion}
       AND (${runOwnsEnvSql('r', 'c')}
         OR EXISTS (SELECT 1 FROM remote_agent_workflow_runs h
           LEFT JOIN remote_agent_conversations hc ON hc.id = h.conversation_id
           WHERE ${postgres ? 'h.id::text' : 'h.id'} = ${dialect.jsonText('r.metadata', 'checkout_handoff.runId')}
             AND ${runOwnsEnvSql('h', 'hc')}))
     ORDER BY r.started_at DESC
     LIMIT 1`;
}

const PREPARING_BINDING_STATUSES = startBindingPreparationStatusSchema.extract([
  'pending',
  'preparing',
  'failed',
]).options;
const PREPARED_BINDING_STATUS = startBindingPreparationStatusSchema.enum.complete;
const QUEUED_REQUEST_STATUS: z.infer<typeof resourceStartRequestStatusSchema> = 'queued';

/**
 * SELECT of the oldest start handed the checkout of a run that owns environment `$1`,
 * while that start still waits: its binding is pending, preparing, or failed and
 * retried, or it is prepared and its start request is queued. The protection follows
 * that recorded state, never its age. A rejected or unmatched binding, and a skipped or
 * withdrawn request, stop counting; an admitted request's run counts through
 * liveRunOwnerSql instead.
 */
function waitingHandoffSql(params: unknown[]): string {
  const postgres = getDatabaseType() === 'postgresql';
  // checkout_from is TEXT on both dialects; Postgres casts it before reading a key.
  const fromRunId = getDialect().jsonText(
    postgres ? '(b.checkout_from::jsonb)' : 'b.checkout_from',
    'runId'
  );
  const [prepared, queued] = [
    placeholders(params, [PREPARED_BINDING_STATUS]),
    placeholders(params, [QUEUED_REQUEST_STATUS]),
  ];
  const preparing = placeholders(params, PREPARING_BINDING_STATUSES);
  return `SELECT b.receipt_id, b.binding_id, h.id AS from_run_id, q.id AS request_id
     FROM remote_agent_start_receipt_bindings b
     JOIN remote_agent_workflow_runs h ON ${postgres ? 'h.id::text' : 'h.id'} = ${fromRunId}
     LEFT JOIN remote_agent_conversations hc ON hc.id = h.conversation_id
     LEFT JOIN remote_agent_resource_start_requests q
       ON b.preparation_status = ${prepared} AND q.receipt_id = b.receipt_id
         AND q.binding_id = b.binding_id AND q.status = ${queued}
     WHERE b.checkout_from IS NOT NULL
       AND ${runOwnsEnvSql('h', 'hc')}
       AND (b.preparation_status IN (${preparing}) OR q.id IS NOT NULL)
     ORDER BY b.created_at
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
  const open = (table: string) =>
    `EXISTS (SELECT 1 FROM ${table} o WHERE o.run_id = ${runId} AND o.closed_as IS NULL)`;
  return `SELECT a.id AS asking_run_id, i.key AS asking_item_key,
       CASE WHEN ${open('remote_agent_item_asks')} THEN 'asks' ELSE 'waits' END AS held_by
     FROM remote_agent_workflow_runs a
     JOIN remote_agent_items i ON i.id = a.item_id
     JOIN remote_agent_isolation_environments e
       ON ${postgres ? 'e.id::text' : 'e.id'} = $1 AND e.codebase_id = a.codebase_id
         AND e.working_path = ${getDialect().jsonText('a.metadata', 'asks_checkout.worktree')}
     WHERE ${open('remote_agent_item_asks')} OR ${open('remote_agent_item_waits')}
     ORDER BY a.started_at DESC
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

/**
 * Who holds environment `envId`'s checkout, from one statement and so one snapshot (see
 * the module comment). Every arm is always read; a caller cannot ask for runs only.
 * `release` is a caller's settlement of a failed run (FailedRunRelease); `excludeRunId`
 * leaves out a run still deciding about its own checkout. `handoffOnly` reports as the
 * holder only the start or asks the checkout is promised to, even when a run also holds it.
 */
export async function readCheckoutHolders(
  envId: string,
  options: { release?: FailedRunRelease; excludeRunId?: string; handoffOnly?: boolean } = {}
): Promise<CheckoutHolders> {
  const { release, excludeRunId, handoffOnly = false } = options;
  const params: unknown[] = [envId];
  const owner = liveRunOwnerSql(params, undefined, excludeRunId);
  const released = release ? liveRunOwnerSql(params, release, excludeRunId) : undefined;
  const handoff = waitingHandoffSql(params);
  const hold = openAsksHoldSql();
  const result = await pool.query<{
    owner_id: string | null;
    owner_status: string | null;
    released_id: string | null;
    released_status: string | null;
    receipt_id: string | null;
    binding_id: string | null;
    from_run_id: string | null;
    request_id: string | null;
    asking_run_id: string | null;
    asking_item_key: string | null;
    held_by: 'asks' | 'waits' | null;
  }>(
    `SELECT o.id AS owner_id, o.status AS owner_status,
       ${released ? 's.id' : 'NULL'} AS released_id, ${released ? 's.status' : 'NULL'} AS released_status,
       w.receipt_id, w.binding_id, w.from_run_id, w.request_id,
       k.asking_run_id, k.asking_item_key, k.held_by
     FROM (SELECT 1 AS one) base
     LEFT JOIN (${owner}) o ON 1 = 1
     ${released ? `LEFT JOIN (${released}) s ON 1 = 1` : ''}
     LEFT JOIN (${handoff}) w ON 1 = 1
     LEFT JOIN (${hold}) k ON 1 = 1`,
    params
  );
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
 * The newest run, of any project, that can still act at `path` or anywhere under it: the
 * holder of a directory tree a deletion would remove whole (a project's clone, with any
 * project registered inside it), which has no isolation environment for the lease to claim.
 */
export async function readCheckoutTreeHolder(path: string): Promise<CheckoutHolder | null> {
  const params: unknown[] = [path, `${path}/`];
  const unclaimable = placeholders(params, UNCLAIMABLE_WORKFLOW_STATUSES);
  // A prefix compare, not LIKE: a path may hold `%` or `_`.
  const result = await pool.query<{ id: string; status: string }>(
    `SELECT id, status FROM remote_agent_workflow_runs
     WHERE (working_path = $1
         OR SUBSTR(working_path, 1, LENGTH(CAST($2 AS TEXT))) = CAST($2 AS TEXT))
       AND status NOT IN (${unclaimable})
     ORDER BY started_at DESC
     LIMIT 1`,
    params
  );
  const row = result.rows[0];
  return row
    ? runHolder({ id: String(row.id), status: readWorkflowRunStatus(String(row.id), row.status) })
    : null;
}

function toWaitingHandoff(row: {
  receipt_id: string | null;
  binding_id: string | null;
  from_run_id: string | null;
  request_id: string | null;
}): Extract<WaitingHandoff, { receiptId: string }> {
  const start = {
    receiptId: String(row.receipt_id),
    bindingId: String(row.binding_id),
    fromRunId: String(row.from_run_id),
  };
  return row.request_id === null
    ? { ...start, waitingFor: 'preparation' }
    : { ...start, waitingFor: 'capacity', requestId: String(row.request_id) };
}
