/**
 * How `item title-set`, `item priority-set` and `item priority-withdraw` read as CLI text. The
 * commands themselves are the operator table's (`./operator-operations`).
 */
import type { itemOperationEntries } from '@archon/core/operations/item-operations';
import type { OperationText } from './operator-operations';
import { prioritySourceText } from './workflow-item-text';

type ItemEntries = typeof itemOperationEntries;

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
};
