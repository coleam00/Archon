/**
 * How the trigger operations (`trigger retry`, by receipt or by a stopped item's ref) read as
 * CLI text. The command itself is the operator table's (`./operator-operations`); a refusal
 * prints its message.
 */
import type { AttentionStart } from '@archon/core/operations/attention-operations';
import {
  snapshotNote,
  type TriggerRetryResult,
  type triggerOperationEntries,
} from '@archon/core/operations/trigger-operations';
import { retryCommand } from '@archon/workflows/attention-text';
import type { OperationText } from './operator-operations';

type TriggerEntries = typeof triggerOperationEntries;

/** What each trigger operation prints. */
export const TRIGGER_OPERATION_TEXT: {
  [Name in keyof TriggerEntries]: OperationText<TriggerEntries[Name]>;
} = {
  triggerRetry: {
    text: async result => ('ref' in result ? handOffText(result) : receiptText(result)).join('\n'),
  },
};

/** A refused start started again: its new receipt and where its start stands. */
function receiptText(result: Extract<TriggerRetryResult, { receiptId: string }>): string[] {
  return [
    result.replay
      ? `Receipt ${result.retries} was already retried as ${result.receiptId}; nothing was started again.`
      : `Retried receipt ${result.retries} as ${result.receiptId}.`,
    ...startLines(result.start),
    ...(result.snapshot ? [snapshotNote(result.bindingRevision)] : []),
    `See it: archon trigger inspect ${result.receiptId}`,
  ];
}

/** A hand-off finished: each file the stop listed, and each start it made or refused. */
function handOffText(result: Extract<TriggerRetryResult, { ref: string }>): string[] {
  return [
    `Handed the end of run ${result.runId} on to the trigger files its stop listed:`,
    ...result.files.flatMap(file => {
      switch (file.status) {
        case 'handed_on':
          return [
            `  ${file.file}: ${file.starts.length === 0 ? 'binds nothing of this run; nothing started' : 'handed on'}`,
            ...file.starts.flatMap(start => [
              ...startLines(start).map(line => `    ${line}`),
              `    See it: archon trigger inspect ${start.receiptId}`,
            ]),
          ];
        case 'replay':
          return [`  ${file.file}: already handed on by another retry; nothing was started again`];
        case 'still_unread':
          return [`  ${file.file}: still does not read: ${file.reason}`, `    fix: ${file.fix}`];
        case 'waits_for_asks':
          return [
            `  ${file.file}: the asks the run left are still open; their settlement hands it on`,
          ];
      }
    }),
  ];
}

/** Where one start stands, binding by binding, and why it was refused when it was. */
function startLines(start: AttentionStart): string[] {
  return [
    ...(start.outcome === 'unmatched' && start.reason !== undefined
      ? [`Not started: ${start.reason}`]
      : []),
    ...start.bindings.map(
      binding =>
        `The start of ${binding.workflow ?? 'its workflow'} (binding ${binding.bindingId}) is ${binding.status}${binding.status === 'pending' ? `; host '${binding.hostId ?? 'none'}' prepares it on its next drain` : ''}${binding.retryable ? `; once its cause is fixed: ${retryCommand({ receipt: start.receiptId, binding: binding.bindingId })}` : ''}.`
    ),
    ...(start.unread === undefined
      ? []
      : [`Where the start stands could not be read: ${start.unread}.`]),
  ];
}
