/**
 * What the search of the console's Runs page finds: the one owner of the rule, for the runs
 * (`listDashboardRuns`) and for the starts that have no run yet (`listStartsWithoutRun`).
 */
import { getDatabaseType, pool } from './connection';

/** Where one read has what the search looks in, as SQL. */
interface SearchedColumns {
  /** Text found anywhere in it. */
  texts: readonly string[];
  /** Found by what it starts with. */
  id: string;
  /** The project, found by its name. */
  codebaseId: string;
  /** The item, found by its key or title. */
  itemId: string;
}

/** SQL true for a row that holds `search`, which it pushes onto `params`. */
export function searchCondition(
  params: unknown[],
  search: string,
  { texts, id, codebaseId, itemId }: SearchedColumns
): string {
  const text = `$${String(params.push(search))}`;
  // A substring function, not LIKE, so `%` and `_` are literal. SQLite's lower() folds ASCII
  // only; the "C" collation makes PostgreSQL's do the same, whatever the database's locale.
  const position = (column: string): string =>
    getDatabaseType() === 'postgresql'
      ? `strpos(lower(${column} COLLATE "C"), lower(${text}::text COLLATE "C"))`
      : `instr(lower(${column}), lower(${text}))`;
  // Subqueries, not joins: the counts of runs read this condition too, and they join nothing.
  return `(${texts.map(column => `${position(column)} > 0`).join(' OR ')}
           OR ${position(id)} = 1
           OR ${codebaseId} IN (SELECT id FROM remote_agent_codebases WHERE ${position('name')} > 0)
           OR ${itemId} IN (SELECT id FROM remote_agent_items WHERE ${position('key')} > 0 OR ${position('title')} > 0))`;
}

/** What the search looks in for a start with no run, once it is placed. */
export interface SearchedStart {
  startId: string | null;
  workflow: string | null;
  message: string | null;
  /** Searched beside the item's own row, which a start may come before. */
  itemKey: string | null;
  codebaseId: string | null;
  itemId: string | null;
}

/**
 * Those of `starts` that hold `search`, in their order. They go to the database as values: a start
 * keeps its workflow and message in stored JSON that may not read, and its project and item are
 * found by reading, so no column has them.
 */
export async function searchStarts<T extends SearchedStart>(
  starts: readonly T[],
  search: string
): Promise<T[]> {
  const params: unknown[] = [
    JSON.stringify(
      starts.map((start, n) => ({
        n,
        id: start.startId,
        workflow: start.workflow,
        message: start.message,
        item_key: start.itemKey,
        codebase_id: start.codebaseId,
        item_id: start.itemId,
      }))
    ),
  ];
  const rows =
    getDatabaseType() === 'postgresql'
      ? `json_to_recordset($1::json) AS s(n int, id text, workflow text, message text,
           item_key text, codebase_id uuid, item_id uuid)`
      : `(SELECT value ->> 'n' AS n, value ->> 'id' AS id, value ->> 'workflow' AS workflow,
                 value ->> 'message' AS message, value ->> 'item_key' AS item_key,
                 value ->> 'codebase_id' AS codebase_id, value ->> 'item_id' AS item_id
            FROM json_each($1)) s`;
  const found = await pool.query<{ n: number }>(
    `SELECT s.n FROM ${rows} WHERE ${searchCondition(params, search, {
      texts: ['s.workflow', 's.message', 's.item_key'],
      id: 's.id',
      codebaseId: 's.codebase_id',
      itemId: 's.item_id',
    })}`,
    params
  );
  const held = new Set(found.rows.map(({ n }) => n));
  return starts.filter((_, n) => held.has(n));
}
