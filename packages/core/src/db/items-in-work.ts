/**
 * Which items are in work on a resource, and so count against its items limit
 * (`concurrency.items.<resource>`): the one owner of that rule. Admission, the reports of it and
 * `capacity list` all read it here, inside their own transaction.
 *
 * An item counts while it is underway on the resource (`underwayRun`) and its next move is the
 * engine's or an event's. It does not count while it rests until somebody acts, or the limit
 * would stop all new work without a word (`countedItems`).
 */
import { waitsForOperator } from '@archon/workflows/given-up-attention';
import type { ResourceSlotInspection } from '@archon/workflows/schemas/resource-slot';
import { getDialect } from './connection';
import { currentChangeMerged } from './item-changes';
import { stoppedItemRunsSql } from './item-stops';
import { launchRunsStep, stepRun } from './item-step';
import { underwayRun } from './item-underway';
import { ITEM_COLUMNS, itemOf, type ItemRow } from './items';
import type { LiveAdmissionRun } from './live-admission-runs';
import type { AdmissionFacts, TransactionQuery } from './resource-slots';
import { sqlInList } from './sql-in-list';
import { liveRunCondition } from './workflow-run-reads';

/** The items limit of a resource with the items that count against it, as the slot read lists them. */
type ItemsInWork = NonNullable<ResourceSlotInspection['items']>;
type ItemInWork = ItemsInWork['inWork'][number];

/** The items limit of `resource` and what counts against it now; null, reading nothing, without one. */
export async function readItemsInWork(
  query: TransactionQuery,
  facts: Pick<AdmissionFacts, 'config' | 'holds' | 'live'>,
  resource: string
): Promise<ItemsInWork | null> {
  const limit = facts.config.itemLimits().get(resource);
  if (limit === undefined) return null;
  const underway = await query<ItemRow & { run_id: string }>(itemsUnderwaySql(), [resource]);
  const candidates = underway.rows.map(row => ({ ...itemOf(row), runId: String(row.run_id) }));
  return { limit, inWork: await countedItems(query, facts, candidates) };
}

/**
 * Every item underway on the resource `$1`, with the run that makes it so. Only an item whose
 * current change is not merged, or one with a live run on the resource, can be underway; asking
 * that first keeps the read off the run trees of every merged item there ever was.
 */
export function itemsUnderwaySql(): string {
  const live = getDialect().indexedBy('idx_workflow_runs_live');
  return `WITH RECURSIVE up(parent_run_id, item_id) AS (
      SELECT r.parent_run_id, r.item_id FROM remote_agent_workflow_runs r${live}
       WHERE ${liveRunCondition('r')} AND EXISTS (
         SELECT 1 FROM remote_agent_resource_start_requests q
          WHERE q.id = r.id AND q.status = 'admitted' AND q.resource_key = $1)
      UNION
      SELECT (SELECT p.parent_run_id FROM remote_agent_workflow_runs p WHERE p.id = up.parent_run_id),
             (SELECT p.item_id FROM remote_agent_workflow_runs p WHERE p.id = up.parent_run_id)
        FROM up WHERE up.parent_run_id IS NOT NULL)
    SELECT found.* FROM (
      SELECT ${ITEM_COLUMNS}, i.created_at, ${underwayRun('i.id', '$1')} AS run_id
        FROM remote_agent_items i
       WHERE NOT ${currentChangeMerged('i.id')}
          OR i.id IN (SELECT up.item_id FROM up WHERE up.item_id IS NOT NULL)) found
     WHERE found.run_id IS NOT NULL
     ORDER BY found.created_at, found.id`;
}

/**
 * Those of `items`, all underway, that count. The first line that holds decides each:
 *
 * 1. A hold keeps it: no.
 * 2. A live step of it goes on without a person (`waitsForOperator`): yes.
 * 3. A live step waits for a person, or the item has an open ask: no.
 * 4. A step of it is queued, on any resource: yes.
 * 5. It is stopped or failed: no.
 * 6. Other items are `part_of` it: no, its work goes on in them and they count themselves.
 * 7. Else yes: it is between two stages, or waits for an event such as its checks.
 */
async function countedItems(
  query: TransactionQuery,
  { holds, live }: Pick<AdmissionFacts, 'holds' | 'live'>,
  items: readonly ItemInWork[]
): Promise<ItemInWork[]> {
  const free: ItemInWork[] = [];
  for (const item of items)
    if ((await holds.keeping({ projectKey: item.projectKey, itemId: item.id })).length === 0)
      free.push(item);
  if (free.length === 0) return [];
  const rests = await readRest(query, live, free);
  return free.filter(({ id }) => !rests(id));
}

/** Lines 2 to 7 of `countedItems`: whether an item of `items` rests, so does not count. */
async function readRest(
  query: TransactionQuery,
  live: readonly LiveAdmissionRun[],
  items: readonly ItemInWork[]
): Promise<(itemId: string) => boolean> {
  const ids = items.map(({ id }) => id);
  const onItems = async <T extends object>(sql: string): Promise<(T & { item_id: string })[]> => {
    const params: unknown[] = [];
    const list = sqlInList(params, ids);
    const { rows } = await query<T & { item_id: string }>(`${sql} IN (${list})`, params);
    return rows.map(row => ({ ...row, item_id: String(row.item_id) }));
  };
  const steps = await onItems<{ id: string }>(
    `SELECT w.id, w.item_id FROM remote_agent_workflow_runs w${getDialect().indexedBy('idx_workflow_runs_live')}
      WHERE ${liveRunCondition('w')} AND ${stepRun('w')} AND w.item_id`
  );
  const asks = await onItems(
    'SELECT item_id FROM remote_agent_item_asks WHERE closed_as IS NULL AND item_id'
  );
  const queued = await onItems<{ launch: unknown }>(
    "SELECT item_id, launch FROM remote_agent_resource_start_requests WHERE status = 'queued' AND item_id"
  );
  const wholes = await onItems(
    "SELECT to_item_id AS item_id FROM remote_agent_item_links WHERE kind = 'part_of' AND ended_at IS NULL AND to_item_id"
  );
  const idsOf = (rows: readonly { item_id: string }[]): ReadonlySet<string> =>
    new Set(rows.map(row => row.item_id));
  const liveRuns = new Map(live.filter(run => !run.held).map(run => [run.id, run]));
  const goesOn = idsOf(
    steps.filter(({ id }) => {
      const run = liveRuns.get(String(id));
      return run === undefined || !waitsForOperator(run, other => liveRuns.get(other));
    })
  );
  const waits = idsOf([...steps, ...asks]);
  const starts = idsOf(queued.filter(({ launch }) => launchRunsStep(launch) === 'step'));
  const resting = new Set([...idsOf(wholes), ...(await stoppedItemsOf(query, ids))]);
  return id => !goesOn.has(id) && (waits.has(id) || (!starts.has(id) && resting.has(id)));
}

/**
 * Those of `items` that have a stop or an open failure now (`stoppedItemRunsSql`), read in the
 * caller's transaction. A repair underway is the caller's to look at: it ends no failure yet.
 */
async function stoppedItemsOf(
  query: TransactionQuery,
  items: readonly string[]
): Promise<ReadonlySet<string>> {
  if (items.length === 0) return new Set();
  const params: unknown[] = [];
  const { rows } = await query<{ item_id: string }>(
    `SELECT DISTINCT stop.item_id FROM (${stoppedItemRunsSql(params, { runs: [], items })}) stop`,
    params
  );
  return new Set(rows.map(row => String(row.item_id)));
}
