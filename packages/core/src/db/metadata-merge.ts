/**
 * The one writer of a `jsonMerge` metadata UPDATE. `jsonMerge` replaces a stored value that
 * is not a JSON object (JSON null, an array, a scalar, malformed text) with the patch, so
 * the old value is gone once the UPDATE lands. This module owns the warning for that loss:
 * it locks the row, runs the UPDATE and, only when the UPDATE changed the row, logs the
 * unreadable value it replaced (`warnMetadataReplaced`, which shares `normalizeMetadata`'s
 * object test). An UPDATE that matches nothing logs nothing.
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
 * Run `sql`, an UPDATE of `target`'s metadata that merges a patch, and warn for each row it
 * changed whose stored metadata it replaced. Inside the caller's transaction when `query`
 * is given, else in its own. The rows are locked before the UPDATE, so the value read is the
 * value replaced (SQLite takes its write lock at BEGIN).
 */
export async function mergeMetadata(
  target: MetadataTarget,
  sql: string,
  params: unknown[],
  query?: TransactionQuery
): Promise<QueryResult<unknown>> {
  const run = async (q: TransactionQuery): Promise<QueryResult<unknown>> => {
    const [where, lockParams] =
      'id' in target ? ['id = $1', [target.id]] : [target.where, target.params];
    const { rows } = await q<{ id: string; metadata: unknown }>(
      `SELECT id, metadata FROM ${target.table} WHERE ${where}${getDialect().rowLock()}`,
      [...lockParams]
    );
    const result = await q(sql, params);
    if (result.rowCount > 0) {
      for (const row of rows)
        warnMetadataReplaced(row.metadata, { [ROW_KEY[target.table]]: row.id });
    }
    return result;
  };
  return query ? run(query) : getDatabase().withTransaction(run);
}
