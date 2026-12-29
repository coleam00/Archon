/**
 * The `unmet_hold` attention item: a condition on an item (`archon hold set --until-item`) that
 * can no longer be met, so what it keeps would wait for good. It is read from the condition's
 * last judgement on each listing and stored nowhere, so it closes by itself once the condition can
 * be met again, is met, or is withdrawn. This module turns the holds into items and says what
 * each one needs.
 */
import { unmetHoldRef } from './attention-item-refs';
import {
  itemProject,
  withPriority,
  type AttentionQueueItem,
  type UnmetHoldQueueItem,
} from './attention-queue';
import { spellWorkflowCommand, CLI_WORKFLOW_SURFACE } from './deps';
import { endItemCommand } from './item-end-command';
import { describeAwaited, withdrawHoldCommand } from './schemas/hold';
import type { IWorkflowStore } from './store';
import { readMemberState, type WorkOrderStore } from './work-order';
import { shellWord } from '@archon/paths/shell-word';

/** The store reads an unmet condition's queue item needs. */
export type UnmetHoldItemStore = Pick<
  IWorkflowStore,
  'listHolds' | 'getItemPriority' | 'getProjectByKey'
> &
  WorkOrderStore;

/**
 * The conditions that can no longer be met, as queue items for
 * `AttentionQueueSource.itemsWithoutRun`, but for one on an item that is closed itself
 * (`readMemberState`), where nothing more is waited for. A held work order with an open part
 * stays listed.
 */
export async function unmetHoldItems(store: UnmetHoldItemStore): Promise<UnmetHoldQueueItem[]> {
  const items: UnmetHoldQueueItem[] = [];
  for (const { until, ...hold } of (await store.listHolds()).holds) {
    if (until?.kind !== 'item_landed' || until.read.answer !== 'cannot') continue;
    if (hold.target.scope !== 'item') continue;
    const { item } = hold.target;
    const state = await readMemberState(store, item);
    if (state !== 'open' && state !== 'unknown') continue;
    items.push({
      kind: 'unmet_hold',
      ref: unmetHoldRef(hold.id),
      project: await itemProject(store, item),
      item,
      priority: (await withPriority(store, item)).priority,
      revision: 1,
      labels: {},
      pausedAt: hold.setAt,
      hold,
      until: { kind: until.kind, item: until.item },
      why: until.read.why,
    });
  }
  return items;
}

/** What the held item waits for and why that will not come, then each way on. */
export function unmetHoldLines(
  item: Extract<AttentionQueueItem, { kind: 'unmet_hold' }>
): string[] {
  const { hold, until, why } = item;
  const held = item.item;
  const reason = hold.reason === null ? '' : `: ${hold.reason}`;
  const restart = spellWorkflowCommand(
    CLI_WORKFLOW_SURFACE,
    `run --workflow <workflow> --project ${shellWord(item.project?.codebaseId ?? until.item.projectKey)} --item ${shellWord(until.item.key)}`
  );
  return [
    `item ${held.key} waits for ${describeAwaited(until)}, which cannot happen as things stand: ${why}`,
    `set by ${hold.setBy} at ${hold.setAt}${reason}`,
    `start its work now, without waiting: ${withdrawHoldCommand(hold)}`,
    `or change what the first line names, such as by starting work again on an item that ended (for ${until.item.key}: ${restart}): this closes, and the wait goes on, once it can land`,
    `or, when nothing more will happen on ${held.key}, end it, or each open part when it is a work order: ${endItemCommand(held, item.project)}`,
  ];
}
