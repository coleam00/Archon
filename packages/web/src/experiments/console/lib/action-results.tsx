/**
 * Where a run action's result goes when its card may close: a page that lists cards gives each
 * one a keeper here, `useRunActions` reports to it, and the page shows the result once the card
 * is off the list. A surface without a keeper shows its results in place only.
 */
import { createContext, useContext, useState, type ReactElement, type ReactNode } from 'react';
import type { ActionResult, ActionRun } from './use-run-actions';

type ReportResult = (run: ActionRun, result: ActionResult) => void;

/** What a result's row says of the card it came from. */
export interface ActedCard {
  /** The card's key in its list: a result shows once no listed card has it. */
  key: string;
  item?: { key: string };
  projectName: string | null;
}

export interface KeptResult {
  card: ActedCard;
  run: ActionRun;
  result: ActionResult;
}

export type KeepResult = (kept: KeptResult) => void;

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

/** The last result of each card, newest first, for as long as the page that holds them is open. */
export function useKeptResults(): {
  kept: readonly KeptResult[];
  keep: KeepResult;
  dismiss: (cardKey: string) => void;
} {
  const [kept, setKept] = useState<readonly KeptResult[]>([]);
  const others = (all: readonly KeptResult[], cardKey: string): KeptResult[] =>
    all.filter(({ card }) => card.key !== cardKey);
  return {
    kept,
    keep: next => {
      const { notice, error, restarted } = next.result;
      const says = notice !== null || error !== null || restarted !== null;
      setKept(prev => [...(says ? [next] : []), ...others(prev, next.card.key)]);
    },
    dismiss: cardKey => {
      setKept(prev => others(prev, cardKey));
    },
  };
}
