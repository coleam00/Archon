/**
 * The asks completed runs left on items, one row an item with asks, newest first: its key and
 * title, how long it has waited, the question and the suggested option. A row is a disclosure:
 * its chevron header opens the ask section (`ItemAsksSection`) as the row's child, inside the
 * row's frame, so there is no second ask form. A row whose asks were all answered here stays
 * where it was, open as it was, showing the answered line until it is dismissed; answered records
 * last this session only, so after a reload the attention list alone decides the rows (#240).
 *
 * The console's accent marks the suggested answer and the open row (owner, 11/26); never green,
 * which read as if the ask were already answered.
 */
import { ChevronRight } from 'lucide-react';
import { useState, type ReactElement } from 'react';
import { useLocation } from 'react-router';
import { humaniseId } from '../factory/lib/item-card';
import { relativeTime } from '../lib/format';
import { displayItemKey } from '../lib/item-key';
import type { ItemAsk } from '../primitives/run';
import { askGroupKey, ItemAsksSection, type AnsweredAsk, type ItemAsks } from './ItemAsksSection';

/** The element id of an item's row, for a link to it from elsewhere. */
function rowAnchor(groupKey: string): string {
  return `item-asks-${groupKey}`;
}

/** A link from another page names a row in the hash; the page scrolls inside itself. */
function scrollToWhenLinked(element: HTMLElement | null): void {
  if (element !== null && window.location.hash === `#${element.id}`)
    element.scrollIntoView({ block: 'start' });
}

/** How a row names its item, and the stage the item sits at when the page has read it. */
export interface AskName {
  keyText: string;
  title: string;
  stage?: string;
}

/** The item as the ask itself names it: all a page without the project's board read has. */
export function askName({ item }: ItemAsk): AskName {
  return item === undefined
    ? { keyText: 'Item', title: '' }
    : { keyText: displayItemKey(item.key), title: item.title ?? '' };
}

interface Row {
  key: string;
  /** Open asks not answered here this session. */
  asks: ItemAsk[];
  /** The item's asks answered here this session. */
  answered: AnsweredAsk[];
  /** What the header describes: the newest open ask, else the newest answered one. */
  newest: ItemAsk;
  /**
   * The newest wait across open and answered asks, so a row sorts by the same age once answered.
   * Rows of equal age have no fixed order between them.
   */
  sortMs: number;
}

/**
 * One row an item, open or answered here, the item with the newest ask first. An answered ask
 * stays in the list until its refetch lands; it counts as answered, never as open.
 */
function rowsOf(open: readonly ItemAsk[], answered: readonly AnsweredAsk[]): Row[] {
  const rows = new Map<string, Row>();
  const rowOf = (ask: ItemAsk): Row => {
    const key = askGroupKey(ask);
    let row = rows.get(key);
    if (row === undefined) {
      row = { key, asks: [], answered: [], newest: ask, sortMs: 0 };
      rows.set(key, row);
    }
    return row;
  };
  const answeredRefs = new Set(answered.map(record => record.ask.ref));
  for (const ask of open) if (!answeredRefs.has(ask.ref)) rowOf(ask).asks.push(ask);
  for (const record of answered) rowOf(record.ask).answered.push(record);
  for (const row of rows.values()) {
    const every = [...row.asks, ...row.answered.map(record => record.ask)];
    row.sortMs = Math.max(...every.map(pausedMs));
    row.newest =
      newestOf(row.asks) ?? newestOf(row.answered.map(record => record.ask)) ?? row.newest;
  }
  return [...rows.values()].sort((a, b) => b.sortMs - a.sortMs);
}

function newestOf(asks: readonly ItemAsk[]): ItemAsk | undefined {
  return asks.reduce<ItemAsk | undefined>(
    (newest, ask) => (newest === undefined || pausedMs(ask) > pausedMs(newest) ? ask : newest),
    undefined
  );
}

function pausedMs(ask: ItemAsk): number {
  return ask.pausedAt === null ? 0 : Date.parse(ask.pausedAt);
}

function AskRowHeader({
  row,
  name,
  showProject,
  open,
  childId,
  onToggle,
}: {
  row: Row;
  name: AskName;
  showProject: boolean;
  open: boolean;
  childId: string;
  onToggle: () => void;
}): ReactElement {
  const { keyText, title, stage } = name;
  const project = showProject ? row.newest.project : null;
  const recommendation = row.newest.recommendation;
  const recommended = row.newest.options.find(option => option.id === recommendation?.option);
  const openAsks = row.asks.length;
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={childId}
      onClick={onToggle}
      className="flex w-full cursor-pointer items-start gap-3 px-4 py-3 text-left hover:bg-surface-hover"
    >
      <ChevronRight
        aria-hidden
        size={16}
        className={`mt-0.5 shrink-0 text-text-tertiary motion-safe:transition-transform ${open ? 'rotate-90' : ''}`}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="font-mono text-sm text-text-primary">{keyText}</span>
          <span data-item-title className="min-w-0 flex-1 truncate text-sm text-text-secondary">
            {title}
          </span>
          {project === null ? null : (
            <span className="truncate text-console-11 text-text-secondary">· {project.name}</span>
          )}
          {stage === undefined ? null : (
            <span data-stage className="text-console-11 text-text-tertiary">
              {stage}
            </span>
          )}
          {row.newest.pausedAt === null ? null : (
            <span data-age className="text-console-11 text-text-tertiary">
              {relativeTime(row.newest.pausedAt)}
            </span>
          )}
          {openAsks > 1 ? (
            <span className="text-console-11 text-warning">{String(openAsks)} open asks</span>
          ) : null}
        </span>
        <span className="text-sm text-text-primary">{row.newest.message}</span>
        {/* A suggestion on a row with nothing open would read as still pending. */}
        {recommended === undefined || openAsks === 0 ? null : (
          <span data-suggested={recommended.id} className="text-console-12 text-accent-bright">
            Suggested: {recommended.label ?? humaniseId(recommended.id)}
          </span>
        )}
      </span>
    </button>
  );
}

/** A row and, while open, its child: Archon's ask section inside the row's own frame. */
function AskRow({
  row,
  name,
  showProject,
  itemAsks,
  startOpen,
}: {
  row: Row;
  name: AskName;
  showProject: boolean;
  itemAsks: ItemAsks;
  startOpen: boolean;
}): ReactElement {
  const [open, setOpen] = useState(startOpen);
  // Once opened the child stays mounted, hidden while closed, so an answer being written is kept.
  const [opened, setOpened] = useState(startOpen);
  const anchor = rowAnchor(row.key);
  const childId = `${anchor}-child`;
  return (
    <li
      data-needs-row={row.key}
      data-item-key={row.newest.item?.key}
      id={anchor}
      ref={scrollToWhenLinked}
      className="relative overflow-hidden rounded-console-12 border border-border bg-surface"
    >
      {/* The open row's marker is a filled bar, not a border colour: the console theme sets
          every border's colour (`theme.css`, `.console-root *`) over Tailwind's utilities. */}
      {open ? (
        <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-accent-bright" />
      ) : null}
      <AskRowHeader
        row={row}
        name={name}
        showProject={showProject}
        open={open}
        childId={childId}
        onToggle={() => {
          setOpen(!open);
          setOpened(true);
        }}
      />
      {opened ? (
        <div
          id={childId}
          hidden={!open}
          data-needs-child
          className="border-t border-border bg-surface-inset py-3 pl-11 pr-3"
        >
          <ItemAsksSection
            groupKey={row.key}
            item={row.newest.item}
            asks={row.asks}
            answered={row.answered}
            answerRefusals={itemAsks.answerRefusals}
            itemIds={itemAsks.itemIds}
            onAnswered={itemAsks.onAnswered}
            onDismissItem={itemAsks.onDismissItem}
          />
        </div>
      ) : null}
    </li>
  );
}

export function AskRows({
  itemAsks,
  showProject,
  nameOf = askName,
  openSingleAsk = false,
}: {
  itemAsks: ItemAsks;
  showProject: boolean;
  nameOf?: (ask: ItemAsk) => AskName;
  /** Open the row when it is the only one and holds one ask. */
  openSingleAsk?: boolean;
}): ReactElement | null {
  const linked = useLocation().hash.replace(/^#/, '');
  const rows = rowsOf(itemAsks.asks, itemAsks.answered);
  if (rows.length === 0) return null;
  const openOnly = openSingleAsk && rows.length === 1 && rows[0]?.asks.length === 1;
  return (
    <ul className="flex shrink-0 flex-col gap-3">
      {rows.map(row => (
        <AskRow
          key={row.key}
          row={row}
          name={nameOf(row.newest)}
          showProject={showProject}
          itemAsks={itemAsks}
          startOpen={linked === rowAnchor(row.key) || openOnly}
        />
      ))}
    </ul>
  );
}
