import { useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import { AttentionAnswerForm } from './AttentionAnswerPanel';
import * as skill from '../skills';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import { runDetailPath, type ItemAsk, type RunsAttention } from '../primitives/run';

/** An ask this console answered in this browser session, kept to show it as answered. */
export interface AnsweredAsk {
  ask: ItemAsk;
  choose: string[];
  text: string | undefined;
}

/** The item an ask belongs to; an ask whose item is gone stands on its own. */
export function askGroupKey(ask: ItemAsk): string {
  return ask.item?.id ?? ask.ref;
}

/** The asks left on items in a page's scope, how it answers them, and what waits beside them. */
export interface ItemAsks {
  /** Open asks no run holds, in the order the list returns them. */
  asks: ItemAsk[];
  /** What else waits: a board card counts it with the item's asks. */
  others: Pick<RunsAttention, 'runs' | 'stuck' | 'entries'>;
  /** Asks answered here this session, kept until their item is dismissed. */
  answered: AnsweredAsk[];
  answerRefusals: RunsAttention['answerRefusals'];
  /** Every item the list holds open, by a run or an ask. */
  itemIds: RunsAttention['itemIds'];
  onAnswered: (record: AnsweredAsk) => void;
  onDismissItem: (groupKey: string) => void;
}

/** Nothing left on any item. */
export const NO_ITEM_ASKS: ItemAsks = {
  asks: [],
  others: { runs: [], stuck: [], entries: [] },
  answered: [],
  answerRefusals: {},
  itemIds: new Set(),
  onAnswered: () => undefined,
  onDismissItem: () => undefined,
};

/**
 * The asks left on items, from the attention list of the page's scope, with the ones answered in
 * this browser session. Answered asks are not persisted: after a reload the list alone says what
 * is still open.
 */
export function useItemAsks(attention: RunsAttention | undefined): ItemAsks {
  const [answered, setAnswered] = useState<AnsweredAsk[]>([]);
  return {
    asks: attention?.asks ?? NO_ITEM_ASKS.asks,
    others: attention ?? NO_ITEM_ASKS.others,
    answered,
    answerRefusals: attention?.answerRefusals ?? NO_ITEM_ASKS.answerRefusals,
    itemIds: attention?.itemIds ?? NO_ITEM_ASKS.itemIds,
    onAnswered: record => {
      setAnswered(prev => [...prev.filter(r => r.ask.ref !== record.ask.ref), record]);
    },
    onDismissItem: groupKey => {
      setAnswered(prev => prev.filter(record => askGroupKey(record.ask) !== groupKey));
    },
  };
}

/**
 * One item's asks, which its row (`AskRows`) opens: the open ones with their answer forms, then
 * the ones answered here. An answer goes through the answer-by-ref operation; who may answer is
 * the server's call, carried in `answerRefusals`.
 */
export function ItemAsksSection({
  groupKey,
  item,
  asks,
  answered,
  answerRefusals,
  itemIds,
  onAnswered,
  onDismissItem,
}: Omit<ItemAsks, 'others'> & {
  /** The asks' `askGroupKey`. */
  groupKey: string;
  item: ItemAsk['item'];
}): ReactElement {
  const waits = asks.length > 0 || (item !== undefined && itemIds.has(item.id));
  return (
    <article
      data-item-asks={groupKey}
      className="shrink-0 rounded border border-warning/40 bg-surface py-3 pl-4 pr-3"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-console-10 font-semibold uppercase tracking-console-label text-warning">
          Item
        </span>
        <span className="font-mono text-sm text-text-primary">{item?.key ?? 'Item not found'}</span>
      </div>
      {asks.map(ask => (
        <OpenAsk
          key={ask.ref}
          ask={ask}
          refusal={answerRefusals[ask.ref]}
          onAnswered={onAnswered}
        />
      ))}
      {answered.map(record => (
        <AnsweredAskLine key={record.ask.ref} record={record} />
      ))}
      {waits ? null : (
        <div className="mt-3 flex items-center gap-3 text-console-12 text-text-secondary">
          <span>This item no longer waits on anyone.</span>
          <button
            type="button"
            onClick={() => {
              onDismissItem(groupKey);
            }}
            className="rounded border border-border px-2 py-0.5 text-console-11 text-text-tertiary hover:border-border-bright hover:bg-surface-hover hover:text-text-primary"
          >
            Dismiss
          </button>
        </div>
      )}
    </article>
  );
}

/** Records the answer to an ask and refreshes the attention list. */
async function answer(
  ask: ItemAsk,
  onAnswered: (record: AnsweredAsk) => void,
  choose: string[],
  text: string | undefined
): Promise<void> {
  await skill.answerAttentionItem(ask.ref, choose, text);
  onAnswered({ ask, choose, text });
  invalidate(K.runsAttention);
}

function AskedIn({ ask }: { ask: ItemAsk }): ReactElement | null {
  if (ask.askedIn === undefined) return null;
  return (
    <p className="mt-1 text-console-11 text-text-tertiary">
      Asked by{' '}
      <Link className="underline" to={runDetailPath({ id: ask.askedIn.runId, projectId: null })}>
        {ask.askedIn.workflow}
      </Link>
    </p>
  );
}

function OpenAsk({
  ask,
  refusal,
  onAnswered,
}: {
  ask: ItemAsk;
  refusal: string | undefined;
  onAnswered: (record: AnsweredAsk) => void;
}): ReactElement {
  const submit = (choose: string[], text: string | undefined): Promise<void> =>
    answer(ask, onAnswered, choose, text);
  return (
    <div data-ask-ref={ask.ref} className="mt-3">
      <p className="whitespace-pre-wrap text-sm text-text-primary">{ask.message}</p>
      {ask.context !== undefined ? (
        <p className="mt-1 whitespace-pre-wrap text-console-12 text-text-secondary">
          {ask.context}
        </p>
      ) : null}
      <AskedIn ask={ask} />
      {ask.recommendation === undefined ? (
        <p className="mt-1 text-console-12 text-text-primary">
          {ask.noRecommendation === undefined
            ? 'No recommendation. Choose an option.'
            : `No recommendation: ${ask.noRecommendation}`}
        </p>
      ) : null}
      <AttentionAnswerForm fields={ask} submit={submit} refusal={refusal} />
    </div>
  );
}

function AnsweredAskLine({ record }: { record: AnsweredAsk }): ReactElement {
  const { ask, choose, text } = record;
  const chosen = choose
    .map(id => ask.options.find(option => option.id === id)?.label ?? id)
    .join(', ');
  return (
    <div data-ask-ref={ask.ref} className="mt-3">
      <p className="whitespace-pre-wrap text-sm text-text-secondary">{ask.message}</p>
      <p className="mt-1 text-console-12 text-success">
        Answered: {[chosen, text].filter(part => part !== undefined && part !== '').join(': ')}
      </p>
    </div>
  );
}
