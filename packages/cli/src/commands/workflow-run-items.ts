/**
 * The item each listed run is on: one read per run, and the two shapes a listing asks for.
 *
 * It lives beside the run listings rather than inside them because a run stores only
 * `item_id`. Naming the item costs a read, and `--open` and the recent list must name it the
 * same way, so both ask the same object rather than each deriving its own column.
 */
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { getLog } from './workflow-shared';

/** An item a run is on: the key it reads as, and the project that key belongs to. */
export interface RunItemRef {
  project: string;
  key: string;
}

/**
 * `archon workflow inspect`'s item line, or nothing for a run on none. It prints here rather
 * than in `printStatusRun` so the branch that decides whether there is a line stays with the
 * item key, not with the status output's own complexity budget.
 */
export function printItemLine(itemKey: string | null | undefined): void {
  if (itemKey != null) console.log(`  Item:   ${itemKey}`);
}

/** One listing's items, read once: the JSON names them and the table prints them. */
export interface RunItems {
  /**
   * The row's item cell: the key, padded to the widest in the listing so the columns after
   * it line up, and empty for a run on none. Empty when no run in the listing is on an item,
   * which leaves the row as it printed before items were shown.
   */
  cell(runId: string): string;
  /**
   * The runs with the item each is on; `item` is absent for a run on none, including one
   * whose item read failed. A dashboard row's joined `item_key` is dropped, so `item` is the
   * one place the JSON names a run's item.
   */
  named<T extends WorkflowRun & { item_key?: string | null }>(
    runs: readonly T[]
  ): (Omit<T, 'item_key'> & { item?: RunItemRef })[];
}

/**
 * The item each of `runs` is on, by run id. A run stores only `item_id`, so the key is one
 * read per run that has one — the list is already bounded by `--limit`. A run on no item is
 * absent from the map: `workflow:` sub-runs carry no `item_id` of their own, and read as
 * runs on none here as they do in the dashboard's joined `item_key`.
 */
export async function runItemsOf(
  host: WorkflowHost,
  runs: readonly Pick<WorkflowRun, 'id' | 'item_id'>[]
): Promise<RunItems> {
  const refs = new Map<string, RunItemRef>();
  await Promise.all(
    runs.map(async run => {
      if (!run.item_id) return;
      try {
        const item = await host.deps.store.getItem(run.item_id);
        if (item !== null) refs.set(run.id, { project: item.projectKey, key: item.key });
      } catch (error) {
        // One unreadable item must not cost the operator the whole list.
        getLog().warn({ err: error as Error, runId: run.id }, 'cli.workflow_runs_item_read_failed');
      }
    })
  );
  const width = Math.max(0, ...[...refs.values()].map(item => item.key.length));
  return {
    cell: runId => (width === 0 ? '' : `${(refs.get(runId)?.key ?? '').padEnd(width)}  `),
    named: listed =>
      listed.map(({ item_key: _joined, ...run }) => {
        const item = refs.get(run.id);
        return item === undefined ? run : { ...run, item };
      }),
  };
}
