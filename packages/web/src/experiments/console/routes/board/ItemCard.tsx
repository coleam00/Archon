/**
 * One item on the board, and a list of them. The card is Rasmus's (how its run stands, why it
 * needs a decision, the link to a run that waits for an answer) with the iteration detail v1's
 * cards carried (`factory/BoardCardProgress.tsx`). Top right is the item's state as a label,
 * never a control. The card's actions are buttons in a row at its bottom (owner, 11/26): its
 * pull request, and for an item with open asks one "Needs you · N" button linking to the
 * project's Needs you tab filtered to it (`factory/NeedsYouLink.tsx`). There is no item page:
 * the rest of the card opens the run log of the run the item stands at, else its newest run.
 */
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { BoardCardProgress, CARD_BUTTON, CardPrButton } from '../../factory/BoardCardProgress';
import { useCardList } from '../../factory/FactoryCards';
import { useFactoryCards } from '../../factory/cards-context';
import {
  outcomeWordsFor,
  packOf,
  runStageName,
  type CardProgress,
} from '../../factory/lib/item-card';
import { NeedsYouLink } from '../../factory/NeedsYouLink';
import { StalledLink } from '../../factory/StalledLink';
import { relativeTime } from '../../lib/format';
import { ELSEWHERE_LABEL, runDetailPath, stuckLabel } from '../../primitives/run';
import type { ItemRead } from '../../skills/items';
import {
  CHIP,
  changeSizeText,
  decisionReason,
  howItEnded,
  needsDecision,
  runToOpen,
  stalledRunId,
  startHolder,
  standingRun,
  stateChip,
} from './standing';

/**
 * How a card reads under a highlighted work order (`lit`, the ids of its members): a member
 * gets the accent border, which it keeps on hover, and any other card dims.
 */
function litShade(
  lit: ReadonlySet<string> | null | undefined,
  id: string
): { border: string; hoverBorder: string; dimmed: '' | undefined } {
  const plain = { border: 'border-border', hoverBorder: 'hover:border-border-bright' };
  if (lit == null) return { ...plain, dimmed: undefined };
  if (lit.has(id)) return { border: 'border-accent-bright', hoverBorder: '', dimmed: undefined };
  return { border: 'border-border opacity-40', hoverBorder: plain.hoverBorder, dimmed: '' };
}

export function ItemCard({
  read,
  projectId,
  stage,
  progress,
  lit,
  accent,
}: {
  accent?: string;
  read: ItemRead;
  projectId: string;
  /** The exact stage's label (`stageLabel`), shown when the card's column holds more than one. */
  stage?: string;
  progress: CardProgress;
  /** The ids of a highlighted work order's members; null or absent when none is. */
  lit?: ReadonlySet<string> | null;
}): ReactElement {
  const run = standingRun(read);
  const open = runToOpen(read);
  const shade = litShade(lit, read.item.id);
  const packs = useFactoryCards()?.packs ?? null;
  const words = outcomeWordsFor(packs, read);
  const reason = needsDecision(read)
    ? decisionReason(
        read,
        at => runStageName(packs === null ? null : packOf(packs, read), at),
        words
      )
    : startHolder(read)?.text;
  const meta = [
    stage,
    run === undefined
      ? undefined
      : `${run.outcome === null ? run.status : words(run, run.outcome)} · ${relativeTime(run.completedAt ?? run.startedAt)}`,
    changeSizeText(read),
    read.merged === null ? undefined : 'merged',
  ].filter(part => part !== undefined);
  return (
    <li
      data-item={read.item.key}
      data-state={read.standing.state}
      data-dimmed={shade.dimmed}
      className={`relative flex shrink-0 flex-col gap-2 overflow-hidden rounded-console-12 border ${shade.border} bg-surface p-3 ${open === undefined ? '' : `motion-safe:transition-colors motion-safe:duration-150 motion-safe:ease-out ${shade.hoverBorder} hover:bg-surface-elevated`}`}
    >
      {accent === undefined ? null : (
        <span
          aria-hidden="true"
          className="absolute inset-x-0 top-0 h-0.75"
          style={{ background: accent }}
        />
      )}
      {open === undefined ? null : (
        <Link
          data-card-link
          to={runDetailPath({ id: open.id, projectId })}
          aria-label={`${progress.keyText}: open its run log`}
          className="absolute inset-0 rounded-console-12"
        />
      )}
      <div className="flex items-center justify-between gap-2">
        <span data-item-key className="truncate font-mono text-console-12 text-text-tertiary">
          {progress.keyText}
        </span>
        <StateLabel read={read} />
      </div>
      {progress.titleIsKey ? null : (
        <p
          data-item-title
          className={`line-clamp-3 text-console-15 font-semibold leading-snug text-text-primary`}
        >
          {progress.title}
        </p>
      )}
      {meta.length === 0 ? null : (
        <p data-card-meta className="text-console-13 text-text-tertiary">
          {meta.join(' · ')}
        </p>
      )}
      <BoardCardProgress progress={progress} />
      {reason === undefined ? null : (
        <p data-item-reason className="text-console-13 text-text-secondary">
          {reason}
        </p>
      )}
      <CardActions read={read} projectId={projectId} progress={progress} />
    </li>
  );
}

/**
 * The card's actions, a row of buttons at its bottom: the PR, "Needs you · N" for open asks,
 * a run that waits for an answer, each run nothing moves, and a stalled run. Nothing when it has
 * none. Keyed on the asks, not the state: an item can wait with an open ask its standing
 * names no question for. Each button sits above the card-wide link on its own, so the row's gaps
 * still open the run log.
 */
function CardActions({
  read,
  projectId,
  progress,
}: {
  read: ItemRead;
  projectId: string;
  progress: CardProgress;
}): ReactElement | null {
  // A run whose owner is gone, or that nothing can read or continue, waits for no answer: its
  // page offers what moves it, and for a sub-run that is not the page the card opens. Nor does a
  // stalled run or one being stopped, which are still running, or a sub-run whose process is on
  // another machine: its page is linked the same way, and its entry says what to do there.
  const stuckRuns = read.questions.flatMap(question =>
    question.kind === 'unreadable' || question.kind === 'owner_lost'
      ? [{ id: question.run.id, label: stuckLabel(question) }]
      : question.kind === 'owner_elsewhere'
        ? [{ id: question.run.id, label: ELSEWHERE_LABEL }]
        : []
  );
  const [heldByRun] = read.questions.flatMap(question =>
    question.kind !== 'owner_lost' &&
    question.kind !== 'owner_elsewhere' &&
    question.kind !== 'unreadable' &&
    question.kind !== 'stalled' &&
    question.kind !== 'stopping' &&
    'run' in question &&
    question.run !== undefined
      ? [question.run]
      : []
  );
  const stalledRun = stalledRunId(read);
  const holder = startHolder(read)?.holderRunId;
  if (
    progress.pr === null &&
    progress.needsYou === null &&
    heldByRun === undefined &&
    stuckRuns.length === 0 &&
    stalledRun === undefined &&
    holder === undefined
  )
    return null;
  return (
    <div data-card-actions className="mt-1 flex flex-wrap items-center gap-2">
      <CardPrButton pr={progress.pr} />
      {progress.needsYou === null ? null : (
        <NeedsYouLink projectId={projectId} itemKey={read.item.key} count={progress.needsYou} />
      )}
      {heldByRun === undefined ? null : (
        <Link to={runDetailPath({ id: heldByRun.id, projectId })} className={CARD_BUTTON}>
          Its run waits for an answer
        </Link>
      )}
      {stuckRuns.map(({ id, label }) => (
        <Link key={id} to={runDetailPath({ id: id, projectId })} className={CARD_BUTTON}>
          {label} · open its run
        </Link>
      ))}
      {stalledRun === undefined ? null : <StalledLink projectId={projectId} runId={stalledRun} />}
      {holder === undefined ? null : (
        <Link to={runDetailPath({ id: holder, projectId })} className={CARD_BUTTON}>
          Open the run holding it
        </Link>
      )}
    </div>
  );
}

/**
 * The item's state as a label (Running, Waiting, Merged, Stopped…): drawn so it does not read
 * as a control. An item's asks are its Needs you button, never this label.
 */
export function StateLabel({ read }: { read: ItemRead }): ReactElement {
  const state = stateChip(read);
  const packs = useFactoryCards()?.packs ?? null;
  return (
    <span
      data-chip={state}
      className={`shrink-0 select-none whitespace-nowrap rounded px-1.5 py-0.5 text-console-12 font-medium ${CHIP[state].tone}`}
    >
      {state === 'done' ? howItEnded(read, outcomeWordsFor(packs, read)) : CHIP[state].label}
    </span>
  );
}

/** A list of cards, their run records and forge answers read in one batch. */
export function CardList({
  reads,
  projectId,
  stageNameOf,
  className,
  lit,
  accent,
}: {
  accent?: string;
  reads: ItemRead[];
  projectId: string;
  /** The card's exact stage by its label (`stageLabel`), given when its column holds several. */
  stageNameOf?: (read: ItemRead) => string | undefined;
  className: string;
  lit?: ReadonlySet<string> | null;
}): ReactElement {
  const progressOf = useCardList(reads);
  return (
    <ul className={className}>
      {reads.map(read => (
        <ItemCard
          key={read.item.id}
          read={read}
          projectId={projectId}
          stage={stageNameOf?.(read)}
          progress={progressOf(read)}
          lit={lit}
          accent={accent}
        />
      ))}
    </ul>
  );
}
