/**
 * How `item title-set`, `item priority-set`, `item priority-withdraw` and `item list` read as
 * CLI text. The commands themselves are the operator table's (`./operator-operations`).
 *
 * `item list` prints the states read, each listed item as `workflow runs --item` reads it, then
 * how many items of the project stand in each state.
 */
import type { itemListOperationEntries } from '@archon/core/operations/item-list-operations';
import type { itemOperationEntries } from '@archon/core/operations/item-operations';
import { drainedHosts } from '@archon/core/workflows/trigger-host';
import type { OperationText } from './operator-operations';
import { itemReadLines, prioritySourceText } from './workflow-item-text';

type ItemEntries = typeof itemOperationEntries & typeof itemListOperationEntries;

export const ITEM_OPERATION_TEXT: {
  [Name in keyof ItemEntries]: OperationText<ItemEntries[Name]>;
} = {
  itemTitleSet: {
    text: async ({ item }) => `Item ${item.key} is titled: ${item.title ?? ''}`,
  },
  itemPrioritySet: {
    text: async ({ item, priority }) =>
      `Item ${item.key} has priority (${prioritySourceText(priority)}).`,
  },
  itemPriorityWithdraw: {
    text: async ({ item, priority }) =>
      priority === null
        ? `Item ${item.key} has no priority.`
        : // Its own flag is gone, but a work order it is part_of still gives it priority.
          `Item ${item.key} is still priority through ${priority.inheritedFrom.map(order => order.key).join(', ')}; withdraw it there.`,
  },
  itemList: {
    text: async ({ states, items, totals }, store) => {
      const lines = [`Items standing ${states.join(', ')}:`];
      if (items.length === 0) lines.push('  none');
      const served = await drainedHosts(store);
      for (const read of items) lines.push('', ...itemReadLines(read, served));
      const counts = Object.entries(totals)
        .filter(([, count]) => count > 0)
        .map(([state, count]) => `${state} ${String(count)}`);
      lines.push('', `In the project: ${counts.length === 0 ? 'no items' : counts.join(', ')}`);
      return lines.join('\n');
    },
  },
};
