/**
 * Internals shared by the workflow-run database modules. Siblings import these
 * directly; the `./workflows` entry does not re-export them.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import { RUN_AI_CONFIGURATION_METADATA_KEY } from '@archon/workflows/schemas/run-ai-configuration';
import type { RunRecord } from '@archon/workflows/schemas/restart-from';
import {
  CONTAINER_ISOLATION_MARKER,
  ISOLATION_ENV_ID_METADATA_KEY,
  SUBRUN_METADATA_KEYS,
} from '@archon/workflows/schemas/run-metadata';
import { WORKTREE_REMOVAL_OWNER } from '@archon/isolation/types';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import { RunFilesRetiredError } from '@archon/workflows/schemas/workflow-run';
import {
  ResumeCheckoutHeldError,
  ResumeCheckoutReleasedError,
  RunLimitError,
  WorkflowRunStateError,
} from '@archon/workflows/store';
import { getDatabaseType, getDialect } from './connection';
import type { TransactionQuery } from './resource-slots';
import { normalizeMetadata } from './workflow-run-normalization';
export { normalizeMetadata };
import { WorkflowStatusReadError, readWorkflowRunStatus } from './workflow-run-status';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
export function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.workflows');
  return cachedLog;
}

/**
 * A strict event read met a row whose data is not JSON. Its message is fixed: the parser's own
 * message quotes the text it choked on, and event data can hold what a person or an agent
 * wrote, so neither the log line nor this error carries it. The run and row ids locate it.
 */
export class UnreadableEventDataError extends Error {
  override name = 'UnreadableEventDataError';
  constructor(runId: string, eventId: string) {
    super(`Event ${eventId} of run ${runId} holds data that is not JSON`);
  }
}

/**
 * The errors that say what a run or event store call found, not that the database failed. A
 * caller acts on their type, so every call lets them through unchanged. `ConcurrencyConfigError`
 * is not one: operators read it behind the message of the call that failed.
 */
const PASSED_ERRORS = [
  WorkflowStatusReadError,
  UnreadableEventDataError,
  WorkflowRunStateError,
  RunLimitError,
  RunFilesRetiredError,
  ResumeCheckoutHeldError,
  ResumeCheckoutReleasedError,
] as const;

/** Whether a failed store call lets `error` through unchanged (`PASSED_ERRORS`). */
export function isPassedStoreError(
  error: unknown
): error is InstanceType<(typeof PASSED_ERRORS)[number]> {
  return PASSED_ERRORS.some(passed => error instanceof passed);
}

/**
 * The error callers see for `error`, which a run or event store call caught: `error` itself when
 * it is a passed one (`isPassedStoreError`), otherwise `message` with the error's own text and
 * the error as its cause, logged once under `event`.
 */
export function storeFailure(
  error: unknown,
  event: string,
  message: string,
  /** Logged beside the error. */
  fields: Record<string, unknown> = {},
  {
    log = getLog(),
    withholdError = false,
  }: {
    log?: ReturnType<typeof createLogger>;
    /** Log only the error's name: a parser's message can quote stored data. */
    withholdError?: boolean;
  } = {}
): Error {
  if (isPassedStoreError(error)) return error;
  const err = error as Error;
  log.error({ ...(withholdError ? { errorName: err.name } : { err }), ...fields }, event);
  return new Error(`${message}: ${err.message}`, { cause: error });
}

/**
 * Read one run row for a read-merge-write of its metadata, normalized as a run read
 * normalizes it. SQLite holds its write lock from BEGIN, so the merge acts on the row it read.
 * A status this version does not know throws `WorkflowStatusReadError`.
 */
export async function lockedRunRow(
  query: TransactionQuery,
  id: string
): Promise<
  | {
      status: WorkflowRunStatus;
      metadata: Record<string, unknown>;
      item_id: string | null;
      parent_run_id: string | null;
    }
  | undefined
> {
  const result = await query<{
    status: string;
    metadata: unknown;
    item_id: string | null;
    parent_run_id: string | null;
  }>(
    `SELECT status, metadata, item_id, parent_run_id FROM remote_agent_workflow_runs WHERE id = $1${getDialect().rowLock()}`,
    [id]
  );
  const row = result.rows[0];
  return row
    ? {
        ...row,
        status: readWorkflowRunStatus(id, row.status),
        metadata: normalizeMetadata(row.metadata, { workflowRunId: id }),
      }
    : undefined;
}

/**
 * The start side of the checkout lease: true when the checkout the run in
 * `remote_agent_workflow_runs` starts from (its path, or `$2`) is released
 * (`checkoutRelease`). No start may use it. Every transition that moves a run onto its
 * checkout reads this one fragment, in the transaction that moves it and after
 * `lockRunCheckout`: a pending run's claim and its refusal inline, a resume and a fan-out
 * child's recovery through `runCheckoutReleased`.
 */
export function claimCheckoutReleased(): string {
  return `${checkoutRelease()} IS NOT NULL`;
}

/**
 * How the checkout the run starts from is released, as text, or NULL when it is not. For a
 * worktree: `gone` when it has records and none is active, so no removal claim can still clear
 * and leave it in place; `removing` while `withCheckoutRemoval` holds its claim on an active
 * one. A container run works in its own container, so it is `gone` when that environment, found
 * by id because every run of a folder project shares the path, is not active. A checkout with
 * no records is not released.
 */
function checkoutRelease(): string {
  return `COALESCE(${worktreeRelease()}, ${containerRelease()})`;
}

/** The CASE looks an environment up only for a container run. */
function containerRelease(): string {
  const run = (key: string): string =>
    validJson(
      'remote_agent_workflow_runs.metadata',
      getDialect().jsonText('remote_agent_workflow_runs.metadata', key)
    );
  return `(CASE WHEN ${run(CONTAINER_ISOLATION_MARKER.key)} = '${CONTAINER_ISOLATION_MARKER.value}' THEN
             (SELECT 'gone'
                FROM remote_agent_isolation_environments c
               WHERE c.provider = 'container'
                 AND CAST(c.id AS TEXT) = ${run(ISOLATION_ENV_ID_METADATA_KEY)}
                 AND c.status <> 'active')
           END)`;
}

function worktreeRelease(): string {
  const claimed = getDialect().jsonText('e.metadata', WORKTREE_REMOVAL_OWNER);
  return `(SELECT CASE
              WHEN SUM(CASE WHEN e.status = 'active' THEN 1 ELSE 0 END) = 0 THEN 'gone'
              WHEN SUM(CASE WHEN e.status = 'active' AND ${claimed} IS NOT NULL THEN 1 ELSE 0 END) > 0 THEN 'removing'
            END
             FROM remote_agent_isolation_environments e
            WHERE e.provider = 'worktree'
              AND e.codebase_id = remote_agent_workflow_runs.codebase_id
              AND e.working_path = COALESCE(remote_agent_workflow_runs.working_path, CAST($2 AS TEXT))
            GROUP BY e.working_path)`;
}

/**
 * What `lockRunCheckout` returns when the dialect locks rows (PostgreSQL): the stored raw
 * `metadata` of the run row it just locked. A caller that writes the run's metadata through
 * `mergeMetadata` passes this as its `prior`, so `mergeMetadata` reuses this SELECT instead
 * of running its own FOR UPDATE (one statement, kept out of the admission-lock envelope).
 * `undefined` on SQLite, where no row lock runs; `mergeMetadata` then reads its own prior.
 */
export type LockedRunCheckout = { readonly metadata: unknown } | undefined;

/**
 * Lock run `id`'s row, then the worktree records of the checkout it starts from (its path,
 * or `fallbackPath` for a run created without one), so a start onto the checkout and the
 * removal claim are ordered. Removal's claim is one UPDATE of a record row: it waits for
 * this transaction, then its holder read sees the run as moved; or it committed before,
 * and `claimCheckoutReleased`, read after these locks, sees the claim. Without the record
 * lock, PostgreSQL READ COMMITTED lets an uncommitted transition and the claim pass each
 * other.
 *
 * Lock order for every start: run row, then checkout records, then admission
 * (`decideClaim`, `runLimitFact`). Removal holds one record lock at a time.
 * SQLite's write transaction already serializes all of this, so no statement runs there.
 */
export async function lockRunCheckout(
  query: TransactionQuery,
  id: string,
  fallbackPath: string | null = null
): Promise<LockedRunCheckout> {
  const lock = getDialect().rowLock();
  if (!lock) return undefined;
  const { rows } = await query<{ metadata: unknown }>(
    `SELECT id, metadata FROM remote_agent_workflow_runs WHERE id = $1${lock}`,
    [id]
  );
  await query(
    `SELECT e.id FROM remote_agent_isolation_environments e
       JOIN remote_agent_workflow_runs r ON r.id = $1
      WHERE e.provider = 'worktree'
        AND e.codebase_id = r.codebase_id
        AND e.working_path = COALESCE(r.working_path, CAST($2 AS TEXT))
      ORDER BY e.id${getDialect().rowLock('e')}`,
    [id, fallbackPath]
  );
  return rows[0] ? { metadata: rows[0].metadata } : undefined;
}

/**
 * The refusal of a start of run `id` onto its released checkout (`checkoutRelease`), or
 * undefined, read once the run and its checkout are locked (`lockRunCheckout`).
 */
export async function runCheckoutReleased(
  query: TransactionQuery,
  id: string,
  fallbackPath: string | null = null
): Promise<ResumeCheckoutReleasedError | undefined> {
  await lockRunCheckout(query, id, fallbackPath);
  return checkoutRefusal(query, id, fallbackPath);
}

/** `runCheckoutReleased` without the locks, for a caller that moves nothing on the answer. */
export async function checkoutRefusal(
  query: TransactionQuery,
  id: string,
  fallbackPath: string | null = null
): Promise<ResumeCheckoutReleasedError | undefined> {
  const { rows } = await query<{
    status: string;
    workflow_name: string;
    codebase_id: string | null;
    parent_run_id: string | null;
    metadata: unknown;
    released: 'gone' | 'removing' | null;
  }>(
    `SELECT status, workflow_name, codebase_id, parent_run_id, metadata, ${checkoutRelease()} AS released
       FROM remote_agent_workflow_runs WHERE id = $1`,
    [id, fallbackPath]
  );
  const row = rows[0];
  if (!row?.released) return undefined;
  return new ResumeCheckoutReleasedError(
    {
      id,
      status: readWorkflowRunStatus(id, row.status),
      workflow_name: row.workflow_name,
      codebase_id: row.codebase_id,
      parent_run_id: row.parent_run_id,
      metadata: normalizeMetadata(row.metadata, { workflowRunId: id }),
    },
    row.parent_run_id === null ? undefined : await readRunRecord(query, row.parent_run_id),
    row.released === 'gone'
  );
}

/** The record of run `id`, read without a lock: it only words a refusal. */
async function readRunRecord(query: TransactionQuery, id: string): Promise<RunRecord | undefined> {
  const { rows } = await query<Omit<RunRecord, 'metadata'> & { metadata: unknown }>(
    'SELECT id, workflow_name, codebase_id, parent_run_id, metadata FROM remote_agent_workflow_runs WHERE id = $1',
    [id]
  );
  const row = rows[0];
  return row && { ...row, metadata: normalizeMetadata(row.metadata, { workflowRunId: id }) };
}

/**
 * When a run ended, however long ago it started: how old it is for the old-run sweep
 * (`runDeleteOld`) and run-file retention, and what the ended-run list's window is about.
 * Every terminal write records `completed_at` and a resume clears it, so an ended run's
 * `completed_at` is never before its latest start; a row with none (one that has not ended, or
 * an older writer's) is measured from its latest start, the later of `started_at` and
 * `active_phase_started_at`. A CASE rather than GREATEST or SQLite's scalar MAX: both dialects
 * accept it, and a NULL `active_phase_started_at` falls to `started_at`. The file store's
 * `endedAt` states the same rule in TypeScript; the store conformance case 'cleanup ages %s runs
 * by when they ended, and older writers by their latest start' holds the two together on SQLite,
 * PostgreSQL and the file store. `idx_workflow_runs_ended`, `_ended_failed` and `_ended_named` index
 * this expression, so it cannot change without them (sqlite-migrations.test.ts).
 */
export function runEndedAt(alias?: string): string {
  const column = (name: string): string => (alias === undefined ? name : `${alias}.${name}`);
  const [resumed, started] = [column('active_phase_started_at'), column('started_at')];
  return `COALESCE(${column('completed_at')}, CASE WHEN ${resumed} > ${started} THEN ${resumed} ELSE ${started} END)`;
}

/**
 * `expr`, a read of JSON in `column`, guarded for SQLite: it stores JSON as TEXT, so a
 * malformed row must read as NULL instead of failing the whole scan.
 */
export function validJson(column: string, expr: string): string {
  return getDatabaseType() === 'postgresql'
    ? expr
    : `CASE WHEN json_valid(${column}) THEN ${expr} END`;
}

/** Refuse serialization loss of launch policy or child provenance. */
export function serializeRunMetadata(metadata: Record<string, unknown> | undefined): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(metadata ?? {});
  } catch (serializeError) {
    const err = serializeError as Error;

    // Losing launch policy or child provenance changes execution or checkout release safety.
    if (
      metadata &&
      (RUN_AI_CONFIGURATION_METADATA_KEY in metadata ||
        SUBRUN_METADATA_KEYS.parentNodeId in metadata)
    ) {
      getLog().error(
        { err, metadataKeys: Object.keys(metadata) },
        'db.workflow_run_metadata_serialize_failed'
      );
      throw new Error(
        `Failed to serialize workflow metadata: ${err.message}. ` +
          'Metadata contains required AI configuration or child provenance.'
      );
    }

    // Non-critical metadata: fall back to empty object and log warning
    getLog().warn(
      { err, metadataKeys: metadata ? Object.keys(metadata) : [] },
      'db.workflow_run_metadata_serialize_fallback'
    );
    tellOperator(`Part of the run's metadata could not be stored: ${err.message}`);
    return '{}';
  }
  if (!json?.startsWith('{')) throw new Error('Workflow metadata must serialize to an object');
  return json;
}
