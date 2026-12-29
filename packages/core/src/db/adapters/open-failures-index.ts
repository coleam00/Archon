import type { Database } from 'bun:sqlite';
import { prepareGet } from './sqlite-statements';

/**
 * An item's failures that have not ended (`unendedItemFailure` in `item-failures.ts`), so a read of
 * one item's open failures never visits its run history. The predicate is that read's own, with
 * the json_valid guard the steps index has.
 *
 * The index's absence is also what says this database has not run this step. Before it creates
 * the index, the step ends (`run_failed: false`) the failures the earlier rule had closed for
 * good without storing it, or every old one would be listed: a step any later step followed, one
 * deleted since included, a step an end on its item saw fail, since the step that opens the item
 * again would have followed it, and a run no stop shows that a later run of its workflow followed
 * on the item. One hidden only by an open question or wait was going to be listed again and is left.
 * A later open finds the index and marks nothing. Renaming or dropping the index would run the
 * marking again, against failures the current rule still lists; see migrations/000_combined.sql.
 */
export function addOpenFailuresIndex(db: Database): void {
  if (
    prepareGet(
      db,
      "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_workflow_runs_open_failures'"
    )
  )
    return;
  const recorded = (column: string, path: string): string =>
    `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '$.${path}') END`;
  const later = `n.item_id = r.item_id AND n.id <> r.id
         AND (n.started_at > r.started_at OR (n.started_at = r.started_at AND n.rowid > r.rowid))`;
  db.transaction(() => {
    db.run(`UPDATE remote_agent_workflow_runs AS r
       SET metadata = json_set(r.metadata, '$.run_failed', json('false'))
     WHERE r.status = 'failed' AND r.parent_run_id IS NULL AND r.item_id IS NOT NULL
       AND json_valid(r.metadata)
       AND ${recorded('r.metadata', 'run_failed')} IS NOT 0
       AND ${recorded('r.metadata', 'stop_reason.reason')} IS NOT 'outcome_unknown'
       AND CASE
         WHEN ${recorded('r.metadata', 'run_failed')} IS NOT NULL
           OR ${recorded('r.metadata', 'stop_reason.reason')} IS 'launch_failed'
         THEN EXISTS (SELECT 1 FROM remote_agent_workflow_runs n
                       WHERE n.workflow_name = r.workflow_name AND ${later})
         ELSE EXISTS (SELECT 1 FROM remote_agent_workflow_runs n
                       WHERE ${recorded('n.metadata', 'observes_item')} IS NULL AND ${later})
           OR EXISTS (SELECT 1 FROM remote_agent_items i
                       WHERE i.id = r.item_id
                         AND (i.moved_on_at > r.started_at
                           OR (i.moved_on_at = r.started_at AND i.moved_on_tie > r.rowid)))
           OR EXISTS (SELECT 1 FROM remote_agent_item_ends e
                       JOIN remote_agent_item_end_runs k ON k.end_id = e.id
                       WHERE e.item_id = r.item_id AND k.run_id = r.id
                         AND k.execution_claim IS ${recorded('r.metadata', 'execution_claim')})
       END`);
    db.run(
      `CREATE INDEX idx_workflow_runs_open_failures ON remote_agent_workflow_runs(item_id) WHERE item_id IS NOT NULL AND status = 'failed' AND parent_run_id IS NULL AND ${recorded('metadata', 'run_failed')} IS NOT 0`
    );
  })();
}
