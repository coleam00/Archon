/**
 * How `ruling record` and `ruling withdraw` read as CLI text: the ruling, then each start
 * already waiting on the item whose inputs the change does not reach, with how to stop it. A
 * record and a withdrawal say different things about those starts: one runs without the new
 * ruling, the other with the withdrawn one. The commands themselves are the operator table's
 * (`./operator-operations`). No line repeats the ruling's text.
 */
import type {
  rulingOperationEntries,
  UnreachedStart,
} from '@archon/core/operations/ruling-operations';
import type { OperationText } from './operator-operations';
import { withdrawCommand } from '@archon/workflows/trigger-commands';

type RulingEntries = typeof rulingOperationEntries;
type RulingResult = Parameters<OperationText<RulingEntries['rulingRecord']>['text']>[0];

function unreachedLine(start: UnreachedStart, item: RulingResult['item']): string {
  const workflow = start.workflow ?? 'unreadable launch';
  return start.phase === 'queued'
    ? `  ${workflow}, queued (received ${start.receivedAt}): \`${withdrawCommand(start.requestId)}\` stops it`
    : `  ${workflow}, not yet prepared (receipt ${start.receiptId}, received ${start.receivedAt}): nothing withdraws it before it queues; \`archon hold set --project ${item.projectKey} --item ${item.key}\` keeps it from starting`;
}

/** The headline, then `none` or `lead` and a line per unreached start. */
function rulingText(
  headline: string,
  { none, lead }: { none: string; lead: string },
  { item, unreached }: RulingResult
): string {
  if (unreached.length === 0) return `${headline}\n${none}`;
  return [headline, lead, ...unreached.map(start => unreachedLine(start, item))].join('\n');
}

export const RULING_OPERATION_TEXT: {
  [Name in keyof RulingEntries]: OperationText<RulingEntries[Name]>;
} = {
  rulingRecord: {
    text: async result =>
      rulingText(
        `Ruling ${result.ruling.id} recorded on item ${result.item.key} of project ${result.item.projectKey}.`,
        {
          none: 'No start waiting on the item was caused before it.',
          lead: "These starts waiting on the item were caused before it; a stage that takes the item's answers as an input runs without it:",
        },
        result
      ),
  },
  rulingWithdraw: {
    text: async result =>
      rulingText(
        `Ruling ${result.ruling.id} withdrawn from item ${result.item.key} of project ${result.item.projectKey}.`,
        {
          none: 'No start waiting on the item was caused while it stood.',
          lead: "These starts waiting on the item were caused after it was recorded and before it was withdrawn; a stage that takes the item's answers as an input runs with the withdrawn ruling still in them:",
        },
        result
      ),
  },
};
