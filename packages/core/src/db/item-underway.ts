/**
 * Whether work on an item is underway on a resource: the item has a run there, no end of the item
 * saw that run, and the work is not over by a merge. The run is one in the item's tree as item
 * ends read it (`runTree`): a step of the item or a run below one, never a run that only observes
 * it. It was admitted on the resource, and it is live or was claimed (`claimedRun`), so a start
 * that ended while still pending does not count. A run resumed after an end is work again
 * (`notSeen`). Once the item's current change merged (`currentChangeMerged`), only a run that is
 * still live keeps the item underway; a newer change on the item makes its earlier runs count
 * again.
 *
 * Every end is read, not only the newest: an end the engine records sees the steps up to its
 * finishing run only, so a newer end can lack a run an older one saw. A run that cleanup removed
 * counts for nothing.
 */
import { getDialect } from './connection';
import { currentChangeMerged } from './item-changes';
import { notSeen, runTree } from './item-runs-seen';
import { claimedRun } from './item-step';
import { liveRunCondition } from './workflow-run-reads';

/**
 * SQL for the id of the newest run that makes the item `itemSql` names underway on the resource
 * `resourceSql` names, NULL when none does. The admitted request is found by its run's id, which
 * is its own: a hand start's request names no item. `s`, `c`, `t`, `a`, `w`, `k`, `e` and `m` are
 * used inside, so neither argument may use them. `CROSS JOIN` makes SQLite walk the item's few
 * runs rather than every admitted request.
 */
export function underwayRun(itemSql: string, resourceSql: string): string {
  return `(${runTree(itemSql)}
      SELECT w.id FROM tree t
        CROSS JOIN remote_agent_resource_start_requests a
        CROSS JOIN remote_agent_workflow_runs w
       WHERE a.id = t.id AND a.status = 'admitted' AND a.resource_key = ${resourceSql}
         AND w.id = t.id AND (${liveRunCondition('w')}
           OR (${claimedRun('w')} AND NOT ${currentChangeMerged(itemSql)}))
         AND ${notSeen(
           {
             table: 'remote_agent_item_end_runs',
             of: `k.end_id IN (SELECT e.id FROM remote_agent_item_ends e WHERE e.item_id = ${itemSql})`,
           },
           'w'
         )}
       ORDER BY w.started_at DESC, w.${getDialect().rowOrderTieBreaker} DESC LIMIT 1)`;
}

/** SQL true when the item is underway on the resource; the arguments as `underwayRun` takes them. */
export function underwayOn(itemSql: string, resourceSql: string): string {
  return `${underwayRun(itemSql, resourceSql)} IS NOT NULL`;
}
