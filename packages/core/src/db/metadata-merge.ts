/**
 * The one writer of a `jsonMerge` metadata UPDATE. `jsonMerge` replaces a stored value that
 * is not a JSON object (JSON null, an array, a scalar, malformed text) with the patch, so
 * the old value is gone once the UPDATE lands. This module owns the warning for that loss:
 * it either reads the row it is about to replace or takes the caller's already-locked read,
 * runs the UPDATE and, only when the UPDATE changed the row, logs the unreadable value it
 * replaced (`warnMetadataReplaced`, which shares `normalizeMetadata`'s object test). An
 * UPDATE that matches nothing logs nothing.
 *
 * Every UPDATE of runs or isolation environments that contains `jsonMerge` goes through
 * `mergeMetadata`; a raw `jsonMerge` outside it would replace silently.
 */
import { getDialect, pool } from './connection';
import type { QueryResult } from './adapters/types';
import type { TransactionQuery } from './resource-slots';
import { warnMetadataReplaced } from './workflow-run-normalization';

/** The tables whose rows hold a merged metadata column, and the log key naming their rows. */
const ROW_KEY = {
  remote_agent_workflow_runs: 'workflowRunId',
  remote_agent_isolation_environments: 'envId',
} as const;

export type MetadataTable = keyof typeof ROW_KEY;

/**
 * The rows `sql` merges into: one row by `id`, or every row matching `where` (a predicate
 * on `table` numbering its own parameters from $1; `params` are exactly those, so the
 * statement that reads the rows names every parameter it is given).
 */
export type MetadataTarget =
  | { readonly table: MetadataTable; readonly id: string }
  | {
      readonly table: MetadataTable;
      readonly where: string;
      readonly params: readonly unknown[];
    };

/**
 * Options for `mergeMetadata`. `query` runs the UPDATE inside the caller's transaction;
 * without it the UPDATE runs standalone through `pool`. `prior` is the row(s) the caller
 * already locked and whose raw `metadata` it already read: when provided `mergeMetadata`
 * skips the extra `SELECT ... FOR UPDATE` and uses `prior` for the replacement warning.
 * `prior` must carry the raw stored value (not a normalized object), since the warning
 * distinguishes an object from a value that was never one.
 */
export type MetadataMergeOpts = {
  readonly query?: TransactionQuery;
  readonly prior?: ReadonlyArray<{ readonly id: string; readonly metadata: unknown }>;
};

/**
 * Run `sql`, an UPDATE of `target`'s metadata that merges a patch, and warn for each row
 * it changed whose stored metadata it replaced. `opts.query` runs the UPDATE inside the
 * caller's transaction (the caller then owns atomicity with any preceding reads).
 * `opts.prior` lets the caller pass a row it already locked; the SELECT otherwise prepended
 * reads the row, under the dialect row lock, before the UPDATE lands.
 */
export async function mergeMetadata(
  target: MetadataTarget,
  sql: string,
  params: unknown[],
  opts: MetadataMergeOpts | TransactionQuery = {}
): Promise<QueryResult<unknown>> {
  const normalized: MetadataMergeOpts = typeof opts === 'function' ? { query: opts } : opts;
  const { query, prior } = normalized;
  const run = async (q: TransactionQuery): Promise<QueryResult<unknown>> => {
    const rows = prior ?? (await readPriorRows(q, target));
    const result = await q(sql, params);
    if (result.rowCount > 0) {
      for (const row of rows)
        warnMetadataReplaced(row.metadata, { [ROW_KEY[target.table]]: row.id });
    }
    return result;
  };
  if (query) return run(query);
  // Standalone callers (no outer transaction). `pool.query` auto-commits each statement,
  // so the SELECT's `FOR UPDATE` only pins the row for that statement; a concurrent writer
  // could race the UPDATE and the warning could then name a stale prior. This is a
  // diagnostic log, not a correctness invariant. The UPDATE itself is one statement and
  // still atomic. (The alternative, a real transaction via `getDatabase().withTransaction`,
  // would run the Postgres-shaped `FOR UPDATE` against the SQLite tests that mock `pool`
  // without mocking the database, which fails at the SELECT.)
  const poolQuery: TransactionQuery = async (sql2, params2) => pool.query(sql2, params2) as never;
  return run(poolQuery);
}

async function readPriorRows(
  q: TransactionQuery,
  target: MetadataTarget
): Promise<ReadonlyArray<{ id: string; metadata: unknown }>> {
  const [where, lockParams] =
    'id' in target ? ['id = $1', [target.id]] : [target.where, target.params];
  const { rows } = await q<{ id: string; metadata: unknown }>(
    `SELECT id, metadata FROM ${target.table} WHERE ${where}${getDialect().rowLock()}`,
    [...lockParams]
  );
  return rows;
}
