/**
 * How `workflow config` reads as CLI text: one line per item set, and under it what keeps the
 * config it has, with how to stop each. The command itself is the operator table's
 * (`./operator-operations`).
 */
import type { itemConfigOperationEntries } from '@archon/core/operations/item-config-operations';
import type { OperationText } from './operator-operations';
import { itemRunLine } from './run-operation-text';
import { runConfigText } from './workflow-item-text';

type ItemConfigEntries = typeof itemConfigOperationEntries;

export const ITEM_CONFIG_OPERATION_TEXT: {
  [Name in keyof ItemConfigEntries]: OperationText<ItemConfigEntries[Name]>;
} = {
  itemConfigSet: {
    text: async ({ items, unread }) => {
      const lines = items.length === 0 ? ['No open item in the project; nothing was set.'] : [];
      for (const { item, runConfig, keeps } of items) {
        lines.push(`${item.key}: ${runConfigText(runConfig)}`);
        if (keeps.runs.length > 0) {
          lines.push(
            '  These runs keep the config they started with, and resume on it; cancel or abandon one to stop that:'
          );
          lines.push(...keeps.runs.map(run => `  ${itemRunLine(run)}`));
        }
        for (const start of keeps.queued)
          lines.push(
            `  Start ${start.requestId} (${start.workflow ?? 'unreadable launch'}) is queued with its config sealed; \`archon trigger withdraw ${start.requestId}\` withdraws it, and a new start takes the new config.`
          );
        for (const start of keeps.preparing)
          lines.push(
            `  Start ${start.receiptId} (${start.workflow ?? 'unreadable binding'}) was being prepared and may run on the config from before; \`archon trigger inspect ${start.receiptId}\` shows it.`
          );
      }
      for (const { key } of unread)
        lines.push(
          `${key}: not set. Whether it is open does not read; set it by --item once it does.`
        );
      return lines.join('\n');
    },
  },
};
