/**
 * How `item order` reads as CLI text. The command itself is the operator table's
 * (`./operator-operations`).
 */
import type { itemOrderOperationEntries } from '@archon/core/operations/item-order-operation';
import type { OperationText } from './operator-operations';

export const ITEM_ORDER_OPERATION_TEXT: {
  itemOrder: OperationText<(typeof itemOrderOperationEntries)['itemOrder']>;
} = {
  itemOrder: {
    text: async ({ receiptId, project, item, workflowName, status, runId, start }) => {
      const hostId = start.bindings[0]?.hostId;
      const stands =
        status === 'admitted'
          ? `Run ${runId ?? ''} is admitted; watch it with \`archon workflow get ${runId ?? ''}\`.`
          : status === 'queued'
            ? `Its start ${runId ?? ''} is queued; see what it waits for with \`archon trigger inspect ${runId ?? ''}\`.`
            : `Its start is not prepared yet: the next drain of host ${hostId ?? 'its binding names'} prepares it.`;
      return [
        `Ordered item ${item.key} in project ${project.name}: ${workflowName}.`,
        stands,
        `Receipt: ${receiptId}`,
      ].join('\n');
    },
  },
};
