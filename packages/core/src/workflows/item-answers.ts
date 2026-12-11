/**
 * The answers a binding passes a stage: one settled set (`{answers: true}`) or every
 * decision on the item (`{item: 'answers'}`): its answered or withdrawn asks and its
 * standing rulings. Both build each ask entry here, so the two shapes cannot drift apart.
 * The engine passes a ruling's text through and never reads it.
 */
import type { JsonValue } from '@archon/workflows/output-ref';
import type { IWorkflowStore } from '@archon/workflows/store';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { chosenAskOption, type StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import type { ItemAnswerRows } from '../db/item-asks';

export type { ItemAnswerRows };

/**
 * One ask of a settled set as `{answers: true}` passes it: the question, how it closed, the
 * answer and the option it chose, and who closed it, through which surface and when.
 */
export function settledAnswer(row: StoredItemAsk): Record<string, JsonValue> {
  const { closed } = row;
  // Unreachable: a replaced set can never settle, because a replaced ask cannot be closed.
  if (closed === null || closed.as === 'replaced')
    throw new Error(`Ask '${row.id}' is not answered or withdrawn in a settled set`);
  const option = closed.as === 'answered' ? chosenAskOption(row.ask, closed.answer) : undefined;
  return {
    question: row.ask.question,
    closedAs: closed.as,
    answer: closed.as === 'answered' ? closed.answer : null,
    option: option ?? null,
    by: closed.act.by,
    via: closed.act.via,
    at: closed.act.at,
  };
}

/** What `{item: 'answers'}` passes, or why it cannot be read. */
export type ItemAnswers = { entries: JsonValue[] } | { unreadable: string };

/**
 * Every decision on an item, oldest first, so one that changes an earlier one is read last:
 * each answered or withdrawn ask as `settledAnswer` builds it plus the workflow that asked
 * it, and each standing ruling as the store reads it (`ItemRuling`, told apart by
 * `kind: 'ruling'`; an ask entry has no `kind`). Open asks and replaced ones are left out:
 * a replaced ask was never answered, and the set that replaced it carries the question
 * again. A withdrawn ruling is left out: it no longer holds. The sort is stable and rulings
 * go in first, so on a tie a ruling comes before an ask, rulings keep their recording order
 * and asks the item's order (the order they were left), as the item read orders them. One
 * unreadable row makes the whole list unreadable, rather than passing the stage a list with
 * a decision missing.
 *
 * The item read (`placeItem` in `@archon/workflows/item-read`) builds its own `answers`
 * timeline; the conformance test "a binding reading the item's answers holds its standing
 * rulings, as the item read lists them" holds the two together.
 */
export function itemAnswers({ asks, rulings }: ItemAnswerRows): ItemAnswers {
  const held: { at: number; entry: JsonValue }[] = [];
  for (const read of rulings) {
    if ('type' in read)
      return { unreadable: `ruling '${read.rulingId}' on the item cannot be read by this binary` };
    if (read.withdrawn === null) held.push({ at: Date.parse(read.at), entry: read });
  }
  for (const row of asks) {
    if (isAttentionDegraded(row))
      return {
        unreadable: `an ask run '${row.runId}' left on the item cannot be read by this binary`,
      };
    if (row.closed?.as !== 'answered' && row.closed?.as !== 'withdrawn') continue;
    held.push({
      at: Date.parse(row.closed.act.at),
      entry: { ...settledAnswer(row), workflowName: row.workflowName },
    });
  }
  return { entries: held.sort((a, b) => a.at - b.at).map(({ entry }) => entry) };
}

/** Outside a transaction: read the item's asks and rulings and build `{item: 'answers'}`. */
export async function readItemAnswers(
  store: Pick<IWorkflowStore, 'listItemAsks' | 'listItemRulings'>,
  itemId: string
): Promise<ItemAnswers> {
  const [asks, rulings] = await Promise.all([
    store.listItemAsks(itemId),
    store.listItemRulings(itemId),
  ]);
  return itemAnswers({ asks, rulings });
}
