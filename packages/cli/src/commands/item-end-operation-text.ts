/**
 * How `item end` reads as CLI text: the end, then the item's refused starts that leave
 * attention while it holds. The command itself is the operator table's
 * (`./operator-operations`). No line repeats the end's reason.
 */
import type { itemEndOperationEntries } from '@archon/core/operations/item-end-operations';
import { projectLabel } from '@archon/workflows/schemas/registered-project';
import type { OperationText } from './operator-operations';

type ItemEndEntries = typeof itemEndOperationEntries;

export const ITEM_END_OPERATION_TEXT: {
  [Name in keyof ItemEndEntries]: OperationText<ItemEndEntries[Name]>;
} = {
  itemEnd: {
    text: async ({ item, refusedStarts }, store) => {
      const project = projectLabel(item.projectKey, await store.getProjectByKey(item.projectKey));
      const headline = `Item ${item.key} of project ${project} ended.`;
      if (refusedStarts.length === 0) return `${headline}\nNo refused start on it.`;
      const count = refusedStarts.length;
      return [
        headline,
        `${count === 1 ? '1 refused start on it leaves' : `${String(count)} refused starts on it leave`} attention while it stays ended:`,
        ...refusedStarts.map(
          start =>
            `  ${start.ref}: ${start.workflow ?? 'unreadable launch'}, refused at ${start.refusedAt}`
        ),
      ].join('\n');
    },
  },
};
