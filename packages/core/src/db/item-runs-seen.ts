/**
 * The runs a fact about an item saw, and whether work it did not see has started since: one model,
 * read by item ends (`item-ends.ts`), by refused starts (`refused-starts.ts`) and by the queue
 * order, for what an item's ends saw (`item-underway.ts`). A fact copies the runs on its item and every run below them, each with its execution claim, into its own snapshot
 * table in the transaction that records it. It holds until work it did not see starts on the item:
 * a step in the item's tree it did not see, or a run resumed since (every resume writes a fresh
 * claim). The rule compares run identities and claims, never clocks, so a run in the fact's own
 * second, a run whose transaction overlapped the fact's, or two resumes in one second still count.
 * A run that observes the item (`stepRun`) is not in the tree, except in what a refused start
 * copies, since such a run can stand in for it. Deleting runs leaves no trace: deleting runs the
 * fact saw changes nothing, and deleting the run that opened the item makes the fact hold again.
 */
import { EXECUTION_CLAIM_METADATA_KEY } from '@archon/workflows/store';
import { getDatabaseType, getDialect } from './connection';
import { recordedText, stepRun } from './item-step';

/** A fact's snapshot: its table, and the SQL naming the fact's rows in it (alias `k`). */
export interface SeenRuns {
  table: 'remote_agent_item_end_runs' | 'remote_agent_refused_start_runs';
  of: string;
}

/** The execution claim in run `alias`'s metadata, as text. */
function claim(alias: string): string {
  return recordedText(`${alias}.metadata`, EXECUTION_CLAIM_METADATA_KEY);
}

/**
 * The steps of the items `items` (SQL listing item ids) and every run below them, as a
 * recursive `tree(id)`. With `through` (SQL naming a run), only the steps that started no
 * later than that run, in the order `listStoppedItemRuns` reads them. With `steps` (SQL over
 * step alias `s`), only the steps it is true for, and the runs below those. With `observers`, the
 * runs that observe the items too.
 */
export function runTree(
  items: string,
  { through, steps, observers }: { through?: string; steps?: string; observers?: true } = {}
): string {
  const tie = getDialect().rowOrderTieBreaker;
  const notAfter =
    through === undefined
      ? ''
      : ` AND NOT EXISTS (SELECT 1 FROM remote_agent_workflow_runs f WHERE f.id = ${through}
            AND (s.started_at > f.started_at OR (s.started_at = f.started_at AND s.${tie} > f.${tie})))`;
  return `WITH RECURSIVE tree(id) AS (
      SELECT s.id FROM remote_agent_workflow_runs s
       WHERE s.item_id IN (${items})${observers ? '' : ` AND ${stepRun('s')}`}${notAfter}${steps === undefined ? '' : ` AND ${steps}`}
      UNION SELECT c.id FROM remote_agent_workflow_runs c JOIN tree t ON c.parent_run_id = t.id
    )`;
}

/** SQL true for run `alias` when `seen` did not see it, or it was resumed since. */
export function notSeen(seen: SeenRuns, alias: string): string {
  const same = getDatabaseType() === 'sqlite' ? 'IS' : 'IS NOT DISTINCT FROM';
  return `NOT EXISTS (
        SELECT 1 FROM ${seen.table} k
        WHERE ${seen.of} AND k.run_id = CAST(${alias}.id AS TEXT)
          AND k.execution_claim ${same} ${claim(alias)}
      )`;
}

/**
 * SQL naming the first run in `tree` (a `runTree`) that `seen` did not see, or that was
 * resumed since it saw it, as `n.id`; a statement selects from it.
 */
export function unseenRuns(seen: SeenRuns, tree: string): string {
  return `${tree}
      SELECT CAST(n.id AS TEXT) AS id FROM remote_agent_workflow_runs n JOIN tree t ON t.id = n.id
      WHERE ${notSeen(seen, 'n')}`;
}

/** Each snapshot table's key columns, and the parameters that carry the fact's key. */
const FACT_KEYS: Record<SeenRuns['table'], { columns: string; params: string }> = {
  remote_agent_item_end_runs: { columns: 'end_id', params: '$1' },
  remote_agent_refused_start_runs: { columns: 'receipt_id, binding_id', params: '$1, $2' },
};

/**
 * The statement that copies the runs in `tree` into `table`, each with its claim. The fact's
 * key takes the first parameters (`FACT_KEYS`), so the tree's own parameters follow them.
 * Copied in SQL, so each claim compares exactly with the column it came from.
 */
export function copySeenRunsSql(table: SeenRuns['table'], tree: string): string {
  const { columns, params } = FACT_KEYS[table];
  return `${tree}
     INSERT INTO ${table} (${columns}, run_id, execution_claim)
     SELECT ${params}, CAST(r.id AS TEXT), ${claim('r')}
     FROM remote_agent_workflow_runs r JOIN tree t ON t.id = r.id`;
}
