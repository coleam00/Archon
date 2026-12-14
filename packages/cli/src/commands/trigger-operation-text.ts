/**
 * How the trigger operations (`trigger retry`) read as CLI text. The command itself is the
 * operator table's (`./operator-operations`); a refusal prints its message.
 */
import {
  snapshotNote,
  type triggerOperationEntries,
} from '@archon/core/operations/trigger-operations';
import type { OperationText } from './operator-operations';

type TriggerEntries = typeof triggerOperationEntries;

/** What each trigger operation prints. */
export const TRIGGER_OPERATION_TEXT: {
  [Name in keyof TriggerEntries]: OperationText<TriggerEntries[Name]>;
} = {
  retryRefusedStart: {
    text: async result => {
      const { start } = result;
      const lines = [
        result.replay
          ? `Receipt ${result.retries} was already retried as ${result.receiptId}; nothing was started again.`
          : `Retried receipt ${result.retries} as ${result.receiptId}.`,
        ...start.bindings.map(
          binding =>
            `The start of ${binding.workflow ?? 'its workflow'} (binding ${binding.bindingId}) is ${binding.status}${binding.status === 'pending' ? `; host '${binding.hostId ?? 'none'}' prepares it on its next drain` : ''}.`
        ),
        ...(start.unread === undefined
          ? []
          : [`Where the start stands could not be read: ${start.unread}.`]),
        ...(result.snapshot ? [snapshotNote(result.bindingRevision)] : []),
        `See it: archon trigger inspect ${result.receiptId}`,
      ];
      return lines.join('\n');
    },
  },
};
