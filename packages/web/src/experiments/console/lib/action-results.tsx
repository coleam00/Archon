/**
 * Where a run action's result goes when its card may close: a page gives each card, or the run
 * page its action bar, a keeper here, `useRunActions` reports to it, and the page shows the
 * result if the action closed the card.
 */
import { createContext, useContext, useState, type ReactElement, type ReactNode } from 'react';
import type { Run, RunsAttention } from '../primitives/run';
import type { ActionResult, ActionRun } from './use-run-actions';

type ReportResult = (run: ActionRun, result: ActionResult) => void;

/** What a result's row says of the card it came from. */
export interface ActedCard {
  /** The card's key in its list: a result shows while no listed card has it. */
  key: string;
  item?: { key: string };
  projectName: string | null;
}

/** The card of a run the server listed, as its actions' results name it. */
export function runCard({ id, itemKey, projectName }: Run): ActedCard {
  return {
    key: id,
    item: itemKey == null ? undefined : { key: itemKey },
    projectName: projectName ?? null,
  };
}

export interface KeptResult {
  card: ActedCard;
  run: ActionRun;
  result: ActionResult;
}

export type KeepResult = (next: KeptResult) => void;

/** A result with when its answer came, on the clock of `RunsAttention.askedAt`. */
type AnsweredResult = KeptResult & { answeredAt: number };

const context = createContext<ReportResult | null>(null);

/** Hands what the run actions inside `card` did to `keep`. */
export function CardResults({
  card,
  keep,
  children,
}: {
  card: ActedCard;
  keep: KeepResult;
  children: ReactNode;
}): ReactElement {
  return (
    <context.Provider
      value={(run, result) => {
        keep({ card, run, result });
      }}
    >
      {children}
    </context.Provider>
  );
}

/** The surrounding card's keeper, or null outside one. */
export function useReportResult(): ReportResult | null {
  return useContext(context);
}

/**
 * The results of the cards an action closed, newest first, for as long as the page that holds
 * them is open. The first read sent after the answer decides: a card it still lists shows its
 * result itself, so that result is let go, and does not come back when something else closes the
 * card later.
 */
export function useKeptResults(
  listed: ReadonlySet<string>,
  askedAt: RunsAttention['askedAt'] | undefined
): {
  closed: readonly KeptResult[];
  keep: KeepResult;
  dismiss: (cardKey: string) => void;
} {
  const [kept, setKept] = useState<readonly AnsweredResult[]>([]);
  const others = (all: readonly AnsweredResult[], cardKey: string): AnsweredResult[] =>
    all.filter(({ card }) => card.key !== cardKey);
  const shownByCard = ({ card, answeredAt }: AnsweredResult): boolean =>
    listed.has(card.key) && askedAt !== undefined && askedAt >= answeredAt;
  if (kept.some(shownByCard)) setKept(kept.filter(result => !shownByCard(result)));
  return {
    closed: kept.filter(({ card }) => !listed.has(card.key)),
    keep: next => {
      const { notice, error, restarted } = next.result;
      const says = notice !== null || error !== null || restarted !== null;
      const answered = { ...next, answeredAt: performance.now() };
      setKept(prev => [...(says ? [answered] : []), ...others(prev, next.card.key)]);
    },
    dismiss: cardKey => {
      setKept(prev => others(prev, cardKey));
    },
  };
}
