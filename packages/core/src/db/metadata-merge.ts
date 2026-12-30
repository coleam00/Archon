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
import { getDatabase, getDialect } from './connection';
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
 * Options for `mergeMetadata`. `query` runs the merge inside the caller's transaction;
 * without it the merge runs in its own. `prior` is the row(s) the caller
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
 * it changed whose stored metadata it replaced. The rows are locked before the UPDATE in
 * the same transaction, so the value read is the value replaced (SQLite takes its write
 * lock at BEGIN). `prior` skips that read for rows the caller already locked.
 */
export async function mergeMetadata(
  target: MetadataTarget,
  sql: string,
  params: unknown[],
  { query, prior }: MetadataMergeOpts = {}
): Promise<QueryResult<unknown>> {
  const run = async (q: TransactionQuery): Promise<QueryResult<unknown>> => {
    const rows = prior ?? (await readPriorRows(q, target));
    const result = await q(sql, params);
    if (result.rowCount > 0) {
      for (const row of rows)
        warnMetadataReplaced(row.metadata, { [ROW_KEY[target.table]]: row.id });
    }
    return result;
  };
  return query ? run(query) : getDatabase().withTransaction(run);
}

async function readPriorRows(
  q: TransactionQuery,
  target: MetadataTarget
): Promise<ReadonlyArray<{ id: string; metadata: unknown }>> {
  // Several rows are locked in id order, so two merges over the same rows cannot deadlock.
  const [where, lockParams] =
    'id' in target ? ['id = $1', [target.id]] : [`${target.where} ORDER BY id`, target.params];
  const { rows } = await q<{ id: string; metadata: unknown }>(
    `SELECT id, metadata FROM ${target.table} WHERE ${where}${getDialect().rowLock()}`,
    [...lockParams]
  );
  return rows;
}
