/**
 * How `workflow config` reads as CLI text: one line per item set, and under it what keeps the
 * config it has, with how to stop each. The command itself is the operator table's
 * (`./operator-operations`).
 */
import type { itemConfigOperationEntries } from '@archon/core/operations/item-config-operations';
import { inspectStartCommand, withdrawCommand } from '@archon/workflows/start-commands';
import type { OperationText } from './operator-operations';
import { itemRunLine } from './run-operation-text';
import { runConfigText } from './workflow-item-text';

type ItemConfigEntries = typeof itemConfigOperationEntries;

/**
 * How to run a queued stage on the new config instead: nothing starts a withdrawn start
 * again, so the operator starts it by hand from what its stored launch records. A stage on
 * another run's checkout restarts only by adoption, which keeps that run's models.
 */
function queuedOnNewConfig(key: string): string {
  return [
    '  To run a queued stage on the new config instead, read its workflow and inputs with',
    '  `archon start inspect <start-id>` (`workflow`, `binding.intent.launch.inputs`),',
    `  withdraw it with \`${withdrawCommand({ startId: '<start-id>' })}\`, and start it by hand:`,
    `  \`archon workflow run --workflow <workflow> --project <id|name> --item ${key} --input <name>=<value>...\`.`,
    "  Nothing starts a withdrawn start again by itself. A stage that runs on another run's checkout",
    "  starts again only with `--adopt <run-id>`, which runs on that run's models, not the new config.",
  ].join('\n');
}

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
            `  Start ${start.requestId} (${start.workflow ?? 'unreadable launch'}) is queued and runs on the config it was sealed with.`
          );
        if (keeps.queued.length > 0) lines.push(queuedOnNewConfig(item.key));
        for (const start of keeps.preparing)
          lines.push(
            `  Start ${start.startId ?? `of receipt ${start.receiptId}`} (${start.workflow ?? 'unreadable binding'}) was being prepared and may run on the config from before; \`${inspectStartCommand(start)}\` shows it.`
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
