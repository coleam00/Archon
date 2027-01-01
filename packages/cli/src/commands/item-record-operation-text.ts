/**
 * How `item change-record` and `item merge-record` read as CLI text. The commands themselves
 * are the operator table's (`./operator-operations`).
 */
import type { itemRecordOperationEntries } from '@archon/core/operations/item-record-operations';
import type { OperationText } from './operator-operations';

type ItemRecordEntries = typeof itemRecordOperationEntries;

export const ITEM_RECORD_OPERATION_TEXT: {
  [Name in keyof ItemRecordEntries]: OperationText<ItemRecordEntries[Name]>;
} = {
  itemChangeRecord: {
    text: async result => `The item's change is now ${result.change}.`,
  },
  itemMergeRecord: {
    text: async ({ merge, recorded }) =>
      recorded
        ? `Recorded the item as merged (${merge.change}).`
        : `The item keeps its first recorded merge (${merge.change}). If you named its current pull request, that one now reads as merged too.`,
  },
};
