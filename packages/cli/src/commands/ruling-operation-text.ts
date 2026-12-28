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
import { projectLabel, projectSelector } from '@archon/workflows/schemas/registered-project';
import type { OperationText, OperationTextStore } from './operator-operations';
import { withdrawCommand } from '@archon/workflows/trigger-commands';

type RulingEntries = typeof rulingOperationEntries;
type RulingResult = Parameters<OperationText<RulingEntries['rulingRecord']>['text']>[0];

/** `project` is what `--project` takes (`projectSelector`). */
function unreachedLine(start: UnreachedStart, project: string, itemKey: string): string {
  const workflow = start.workflow ?? 'unreadable launch';
  return start.phase === 'queued'
    ? `  ${workflow}, queued (received ${start.receivedAt}): \`${withdrawCommand(start.requestId)}\` stops it`
    : `  ${workflow}, not yet prepared (receipt ${start.receiptId}, received ${start.receivedAt}): \`${withdrawCommand(start.receiptId, start.bindingId)}\` stops it, or \`archon hold set --project ${project} --item ${itemKey}\` keeps it from starting meanwhile`;
}

/** What the ruling did (`done`) and to which item, then `none` or `lead` and a line per unreached start. */
async function rulingText(
  { done, none, lead }: { done: string; none: string; lead: string },
  { ruling, item, unreached }: RulingResult,
  store: OperationTextStore
): Promise<string> {
  const project = await store.getProjectByKey(item.projectKey);
  const headline = `Ruling ${ruling.id} ${done} item ${item.key} of project ${projectLabel(item.projectKey, project)}.`;
  if (unreached.length === 0) return `${headline}\n${none}`;
  return [
    headline,
    lead,
    ...unreached.map(start =>
      unreachedLine(start, projectSelector(item.projectKey, project), item.key)
    ),
  ].join('\n');
}

export const RULING_OPERATION_TEXT: {
  [Name in keyof RulingEntries]: OperationText<RulingEntries[Name]>;
} = {
  rulingRecord: {
    text: async (result, store) =>
      rulingText(
        {
          done: 'recorded on',
          none: 'No start waiting on the item was caused before it.',
          lead: "These starts waiting on the item were caused before it; a stage that takes the item's answers as an input runs without it:",
        },
        result,
        store
      ),
  },
  rulingWithdraw: {
    text: async (result, store) =>
      rulingText(
        {
          done: 'withdrawn from',
          none: 'No start waiting on the item was caused while it stood.',
          lead: "These starts waiting on the item were caused after it was recorded and before it was withdrawn; a stage that takes the item's answers as an input runs with the withdrawn ruling still in them:",
        },
        result,
        store
      ),
  },
};
