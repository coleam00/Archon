/**
 * How `trigger retry-hand-off` reads as CLI text. The command itself is the operator table's
 * (`./operator-operations`); a refusal prints its message.
 */
import type { AttentionStart } from '@archon/core/operations/attention-operations';
import type {
  HandOffRetryResult,
  triggerOperationEntries,
} from '@archon/core/operations/trigger-operations';
import { inspectStartCommand } from '@archon/workflows/start-commands';
import type { OperationText } from './operator-operations';
import { startLines } from './start-operation-text';

type TriggerEntries = typeof triggerOperationEntries;

/** What each trigger operation prints. */
export const TRIGGER_OPERATION_TEXT: {
  [Name in keyof TriggerEntries]: OperationText<TriggerEntries[Name], Name>;
} = {
  triggerRetryHandOff: { text: async result => handOffText(result).join('\n') },
};

/** A hand-off finished: each file the stop listed, and each start it made or refused. */
function handOffText(result: HandOffRetryResult): string[] {
  return [
    `Handed the end of run ${result.runId} on to the trigger files its stop listed:`,
    ...result.files.flatMap(file => {
      switch (file.status) {
        case 'handed_on':
          return [
            `  ${file.file}: ${file.starts.length === 0 ? 'binds nothing of this run; nothing started' : 'handed on'}`,
            ...file.starts.flatMap(start => [
              ...startLines(start).map(line => `    ${line}`),
              ...seeIt(start).map(line => `    ${line}`),
            ]),
          ];
        case 'replay':
          return [`  ${file.file}: already handed on; nothing was started again`];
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

/** How to read each start `start` made; the receipt when a file bound none. */
function seeIt({ receiptId, bindings }: AttentionStart): string[] {
  const names =
    bindings.length === 0
      ? [{ startId: null, receiptId }]
      : bindings.map(b => ({ ...b, receiptId }));
  return names.map(name => `See it: ${inspectStartCommand(name)}`);
}
