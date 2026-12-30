/**
 * The answers a binding passes a stage: one settled set (`{answers: true}`) or every
 * decision on the item (`{item: 'answers'}`). Both build each ask entry here, so the two
 * shapes cannot drift apart. The item's list is `itemAnswerTimeline`'s, the one the item
 * read lists; this only projects it. The engine passes a ruling's text through and never
 * reads it.
 */
import type { JsonValue } from '@archon/workflows/output-ref';
import type { IWorkflowStore } from '@archon/workflows/store';
import { askItemRef } from '@archon/workflows/attention-item-refs';
import {
  ITEM_ANSWER_EVENT_TYPES,
  itemAnswerTimeline,
  itemRunTree,
  type ItemAnswerRows,
} from '@archon/workflows/item-answers';
import { readItemRuns } from '@archon/workflows/item-read';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { chosenAskOption, type StoredItemAsk } from '@archon/workflows/schemas/item-ask';

/**
 * One ask of a settled set as `{answers: true}` passes it: its name when it has one, the question, how it closed, the
 * answer and the option it chose, and who closed it, through which surface and when.
 */
export function settledAnswer(row: StoredItemAsk): Record<string, JsonValue> {
  const { closed } = row;
  // Unreachable: a replaced set can never settle, because a replaced ask cannot be closed.
  if (closed === null || closed.as === 'replaced')
    throw new Error(`Ask '${row.id}' is not answered or withdrawn in a settled set`);
  const option = closed.as === 'answered' ? chosenAskOption(row.ask, closed.answer) : undefined;
  return {
    ...(row.ask.name === undefined ? {} : { name: row.ask.name }),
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
 * Every decision on an item, as the item read lists them (`itemAnswerTimeline`) and in its
 * order, less two that are not decisions a stage acts on: `asks_settled`, which records a
 * set closing, and a withdrawn ruling, which no longer holds. An answer to a wait or gate in
 * one of the item's runs and a standing ruling pass as the item read lists them; an ask
 * entry passes as `settledAnswer` builds it plus the workflow that asked it, and has no
 * `kind`. One unreadable entry makes the whole list unreadable, rather than passing the
 * stage a list with a decision missing.
 */
export function itemAnswers(rows: ItemAnswerRows): ItemAnswers {
  const { answers, unreadable } = itemAnswerTimeline(rows);
  const [first] = unreadable;
  if (first !== undefined) return { unreadable: first };
  const asks = new Map<string, StoredItemAsk>();
  for (const row of rows.asks) if (!isAttentionDegraded(row)) asks.set(askItemRef(row.id), row);
  const entries = answers.flatMap((answer): JsonValue[] => {
    switch (answer.kind) {
      case 'asks_settled':
        return [];
      case 'ruling':
        return answer.withdrawn === null ? [answer] : [];
      case 'ask': {
        const row = asks.get(answer.ref);
        // Unreachable: the timeline builds each ask entry from one of these rows.
        if (row === undefined) throw new Error(`Ask entry '${answer.ref}' has no ask row`);
        return [{ ...settledAnswer(row), workflowName: row.workflowName }];
      }
      case 'attention':
      case 'gate':
        return [answer];
    }
  });
  return { entries };
}

/**
 * Outside a transaction: the rows the item's answers are built from, read as the item read
 * reads them, with the events of the item's run tree (`itemRunTree`).
 */
export async function readItemAnswerRows(
  store: Pick<
    IWorkflowStore,
    'getItem' | 'getItemRuns' | 'listEventsForRuns' | 'listItemAsks' | 'listItemRulings'
  >,
  itemId: string
): Promise<ItemAnswerRows> {
  const item = await store.getItem(itemId);
  // Items are never deleted, so null only for an id no item has: no runs, so no events.
  const found = item === null ? null : await readItemRuns(store, item.projectKey, item.key);
  const tree = found === null ? [] : itemRunTree(found);
  const [events, asks, rulings] = await Promise.all([
    store.listEventsForRuns(tree, ITEM_ANSWER_EVENT_TYPES),
    store.listItemAsks(itemId),
    store.listItemRulings(itemId),
  ]);
  return { events: [...events.values()].flat(), asks, rulings };
}

/** Outside a transaction: read the item's answer rows and build `{item: 'answers'}`. */
export async function readItemAnswers(
  store: Parameters<typeof readItemAnswerRows>[0],
  itemId: string
): Promise<ItemAnswers> {
  return itemAnswers(await readItemAnswerRows(store, itemId));
}
