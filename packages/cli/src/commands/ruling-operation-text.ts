/**
 * How `ruling record` and `ruling withdraw` read as CLI text: the ruling, then each start
 * already waiting on the item that will run without the change, with how to stop it. The
 * commands themselves are the operator table's (`./operator-operations`). No line repeats the
 * ruling's text.
 */
import type {
  rulingOperationEntries,
  UnreachedStart,
} from '@archon/core/operations/ruling-operations';
import type { OperationText } from './operator-operations';

type RulingEntries = typeof rulingOperationEntries;
type RulingResult = Parameters<OperationText<RulingEntries['rulingRecord']>['text']>[0];

function unreachedLine(start: UnreachedStart, item: RulingResult['item']): string {
  const workflow = start.workflow ?? 'unreadable launch';
  return start.phase === 'queued'
    ? `  ${workflow}, queued (received ${start.receivedAt}): \`archon trigger withdraw ${start.requestId}\` stops it`
    : `  ${workflow}, not yet prepared (receipt ${start.receiptId}, received ${start.receivedAt}): nothing withdraws it before it queues; \`archon hold set --project ${item.projectKey} --item ${item.key}\` keeps it from starting`;
}

function rulingText(headline: string, { item, unreached }: RulingResult): string {
  if (unreached.length === 0)
    return `${headline}\nNo start waiting on the item was caused before it.`;
  return [
    headline,
    "These starts waiting on the item were caused before it; a stage that takes the item's answers as an input runs without it:",
    ...unreached.map(start => unreachedLine(start, item)),
  ].join('\n');
}

export const RULING_OPERATION_TEXT: {
  [Name in keyof RulingEntries]: OperationText<RulingEntries[Name]>;
} = {
  rulingRecord: {
    text: async result =>
      rulingText(
        `Ruling ${result.ruling.id} recorded on item ${result.item.key} of project ${result.item.projectKey}.`,
        result
      ),
  },
  rulingWithdraw: {
    text: async result =>
      rulingText(
        `Ruling ${result.ruling.id} withdrawn from item ${result.item.key} of project ${result.item.projectKey}.`,
        result
      ),
  },
};
