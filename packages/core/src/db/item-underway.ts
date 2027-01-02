/**
 * Whether work on an item is underway on a resource: the item has already run there, and no end
 * of the item saw that run. The run is one in the item's tree as item ends read it (`runTree`): a
 * step of the item or a run below one, never a run that only observes it. It was admitted on the
 * resource and claimed (`claimedRun`), so a start that ended while still pending does not count. A
 * run resumed after an end is work again (`notSeen`).
 *
 * Every end is read, not only the newest: an end the engine records sees the steps up to its
 * finishing run only, so a newer end can lack a run an older one saw. A run that cleanup removed
 * counts for nothing.
 */
import { notSeen, runTree } from './item-runs-seen';
import { claimedRun } from './item-step';

/**
 * SQL true when the item `itemSql` names is underway on the resource `resourceSql` names. The
 * admitted request is found by its run's id, which is its own: a hand start's request names no
 * item. `s`, `c`, `t`, `a`, `w`, `k` and `e` are used inside, so neither argument may use them.
 * `CROSS JOIN` makes SQLite walk the item's few runs rather than every admitted request.
 */
export function underwayOn(itemSql: string, resourceSql: string): string {
  return `EXISTS (${runTree(itemSql)}
      SELECT 1 FROM tree t
        CROSS JOIN remote_agent_resource_start_requests a
        CROSS JOIN remote_agent_workflow_runs w
       WHERE a.id = t.id AND a.status = 'admitted' AND a.resource_key = ${resourceSql}
         AND w.id = t.id AND ${claimedRun('w')}
         AND ${notSeen(
           {
             table: 'remote_agent_item_end_runs',
             of: `k.end_id IN (SELECT e.id FROM remote_agent_item_ends e WHERE e.item_id = ${itemSql})`,
           },
           'w'
         )})`;
}
