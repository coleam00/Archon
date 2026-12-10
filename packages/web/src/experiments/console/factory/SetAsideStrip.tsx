/**
 * The items set aside, under the board (ported from v1's `SetAsideStrip.tsx` and
 * `BoardStrips.tsx`, `origin/main`): one line, "N set aside", with a toggle that opens the
 * list below it, so nothing covers the board. Each row: the key, the title, why it is set
 * aside and when its last run ended. A row opens its run log, as a card does. Nothing
 * when none is set aside.
 *
 * `SurveyedStrip` is the same collapsed list for the items only observing runs have touched:
 * the key, the title and the observer's verdict. Nothing when no item is backlog. The title
 * uses the engine's word, "observed", not one pack's stage name. Both strips share `Strip`;
 * each row links to the run that supplied its verdict.
 */
import { useState, type ReactElement, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { ItemRead } from '../skills/items';
import { formatDateTime } from '../lib/format';
import { runDetailPath } from '../primitives/run';
import { runToOpen } from '../routes/board/standing';
import { useForgeTitles } from './FactoryCards';
import type { SetAside, Surveyed } from './lib/board-numbers';
import { itemTitle } from './lib/item-card';

/** The attributes the page's tests find each strip and its count by. */
const STRIP_ATTR = {
  'set-aside': { section: { 'data-set-aside': '' }, count: { 'data-set-aside-count': '' } },
  surveyed: { section: { 'data-surveyed': '' }, count: { 'data-surveyed-count': '' } },
} as const;

type StripKind = keyof typeof STRIP_ATTR;

interface StripRow {
  /** The second line's reason, carrying the attribute the page's tests read. */
  note: ReactElement;
  /** When it happened; null when not recorded. */
  at: string | null;
}

/**
 * One collapsed strip under the board: a heading with its count and a toggle, and a list that
 * reads titles only once it opens. `row` words each entry and `runOf` picks the run its key
 * opens, so each list links the run that supplied the row's verdict.
 */
function Strip<Entry extends { read: ItemRead }>({
  kind,
  projectId,
  heading,
  listId,
  entries,
  row,
  runOf,
}: {
  kind: StripKind;
  projectId: string;
  heading: (count: ReactNode) => ReactNode;
  listId: string;
  entries: readonly Entry[];
  row: (entry: Entry) => StripRow;
  runOf: (entry: Entry) => ItemRead['runs'][number] | undefined;
}): ReactElement | null {
  const [open, setOpen] = useState(false);
  // Stay mounted while a filter hides every row so clearing it preserves the open state.
  if (entries.length === 0) return null;
  return (
    <section {...STRIP_ATTR[kind].section} className="mb-6 flex flex-col gap-3">
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:gap-3">
        <h2 className="min-w-0 rounded-console-12 border border-border bg-surface px-4 py-2 text-console-15 font-semibold text-text-primary md:flex-1">
          {heading(
            <span {...STRIP_ATTR[kind].count} className="tabular-nums">
              {entries.length}
            </span>
          )}
        </h2>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => {
            setOpen(was => !was);
          }}
          className="shrink-0 self-start text-console-13 text-accent motion-safe:transition-colors motion-safe:duration-150 motion-safe:ease-out hover:text-text-primary md:self-center"
        >
          {open ? 'hide them' : 'show them'}
        </button>
      </div>
      {open ? (
        <StripList
          projectId={projectId}
          listId={listId}
          entries={entries}
          row={row}
          runOf={runOf}
        />
      ) : null}
    </section>
  );
}

function StripList<Entry extends { read: ItemRead }>({
  projectId,
  listId,
  entries,
  row,
  runOf,
}: {
  projectId: string;
  listId: string;
  entries: readonly Entry[];
  row: (entry: Entry) => StripRow;
  runOf: (entry: Entry) => ItemRead['runs'][number] | undefined;
}): ReactElement {
  // Read only once the list opens, so a closed strip costs no forge read.
  const titles = useForgeTitles(
    projectId,
    entries.map(entry => entry.read)
  );
  return (
    <ul
      id={listId}
      className="flex flex-col gap-2 rounded-console-12 border border-border bg-surface px-4 py-3"
    >
      {entries.map(entry => {
        const { title, titleIsKey, keyText } = itemTitle(entry.read, titles);
        const { note, at } = row(entry);
        const run = runOf(entry);
        return (
          <li
            key={entry.read.item.id}
            data-item={entry.read.item.key}
            className="flex min-w-0 flex-col text-console-13"
          >
            <span className="flex min-w-0 items-baseline gap-2">
              {run === undefined ? (
                <span className="shrink-0 font-mono text-console-12 text-text-tertiary">
                  {keyText}
                </span>
              ) : (
                <Link
                  to={runDetailPath({ id: run.id, projectId })}
                  aria-label={`${keyText}: open its run log`}
                  className="shrink-0 font-mono text-console-12 text-accent-bright hover:underline"
                >
                  {keyText}
                </Link>
              )}
              {titleIsKey ? null : (
                <span title={title} className="min-w-0 truncate text-text-primary">
                  {title}
                </span>
              )}
            </span>
            <span className="flex flex-wrap items-baseline gap-x-2">
              {note}
              {at === null ? null : (
                <span className="whitespace-nowrap text-console-12 text-text-tertiary">
                  {formatDateTime(at)}
                </span>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export function SetAsideStrip({
  projectId,
  entries,
}: {
  projectId: string;
  entries: readonly SetAside[];
}): ReactElement | null {
  return (
    <Strip
      kind="set-aside"
      projectId={projectId}
      heading={count => <>{count} set aside</>}
      listId="set-aside-list"
      entries={entries}
      row={entry => ({
        note: (
          <span data-set-aside-why className="text-text-secondary">
            {entry.why}
          </span>
        ),
        at: entry.since,
      })}
      runOf={entry => runToOpen(entry.read)}
    />
  );
}

/**
 * The items only observing runs have touched: a collapsed "Observed, not ordered" strip, one
 * row per item with its key, title and the observer's verdict. A row opens the verdict run.
 */
export function SurveyedStrip({
  projectId,
  entries,
}: {
  projectId: string;
  entries: readonly Surveyed[];
}): ReactElement | null {
  return (
    <Strip
      kind="surveyed"
      projectId={projectId}
      heading={count => <>Observed, not ordered {count}</>}
      listId="surveyed-list"
      entries={entries}
      row={entry => ({
        note: (
          <span data-surveyed-verdict className="text-text-secondary">
            {entry.verdict}
          </span>
        ),
        at: entry.at,
      })}
      runOf={entry => entry.run}
    />
  );
}
