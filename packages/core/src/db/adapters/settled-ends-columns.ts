import type { Database } from 'bun:sqlite';
import { prepareAll } from './sqlite-statements';

/**
 * The ends the background passes are finished with, and the indexes of the runs they are not
 * finished with (`settled-ends.ts`); see migrations/000_combined.sql. Beside them, the index of
 * unknown outcomes (`unknownOutcome` in `item-failures.ts`), which the whole read of stops seeks.
 */
export function addSettledEnds(db: Database): void {
  const runs = 'remote_agent_workflow_runs';
  const columns = prepareAll<{ name: string }>(db, `PRAGMA table_info('${runs}')`);
  for (const column of ['tracker_settled_end', 'push_settled_end'])
    if (!columns.some(({ name }) => name === column))
      db.run(`ALTER TABLE ${runs} ADD COLUMN ${column} TEXT`);
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_workflow_runs_tracker_unsettled ON ${runs}(item_id) WHERE item_id IS NOT NULL AND (tracker_settled_end IS NULL OR tracker_settled_end IS NOT completed_at)`
  );
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_workflow_runs_push_unsettled ON ${runs}(completed_at) WHERE (push_settled_end IS NULL OR push_settled_end IS NOT completed_at)`
  );
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_workflow_runs_outcome_unknown ON ${runs}(id) WHERE status = 'failed' AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.stop_reason.reason') END = 'outcome_unknown'`
  );
}
