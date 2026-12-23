/**
 * What needs the operator in a project, on a tab of its own: everything the install-wide Needs
 * you page shows for the project, drawn and counted by the same component (`NeedsYouBody`) from
 * the project's attention list as the server selects it. This page adds what the project's board
 * read knows, the items' titles and stages, and the filter.
 *
 * `?item=<key>` (repeatable or comma-separated; a raw key or an issue number) shows only what
 * waits on those items under a filter bar naming each, with its own remove link when there are
 * several, and "Show all". A filtered item with one ask opens that ask directly.
 */
import { X } from 'lucide-react';
import type { ReactElement } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router';
import { askName, type AskName } from '../components/AskRows';
import { useItemAsks } from '../components/ItemAsksSection';
import { NeedsYouBody, waitingStatus } from '../components/NeedsYouBody';
import { ProjectViewTabs } from '../components/ProjectViewTabs';
import { useForgeTitles } from '../factory/FactoryCards';
import { itemTitle } from '../factory/lib/item-card';
import { useBoardItems } from '../factory/useBoardItems';
import { displayItemKey, matchesItemFilter } from '../lib/item-key';
import { useProjectAttention, waitingCount, waitingOn } from '../lib/pending-input';
import type { ItemAsk, RunsAttention } from '../primitives/run';
import type { Project } from '../primitives/project';
import * as skill from '../skills';
import type { ItemRead } from '../skills/items';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';

/** The issue titles the board reads, as its hook returns them. */
type ForgeTitles = ReturnType<typeof useForgeTitles>;

/** A filtered value as the filter bar names it; `none` once the read found nothing open on it. */
interface FilterEntry {
  value: string;
  keyText: string;
  title: string;
  none: boolean;
}

/** The workflow of the item's run that stands, else its latest: the stage it sits at. */
function stageOf(read: ItemRead): string | undefined {
  const run = read.runs.find(candidate => candidate.id === read.standing.runId) ?? read.runs.at(-1);
  return run?.workflow;
}

/** The `item` filter's values: every `item` param, split on commas, trimmed, each once. */
export function itemFilter(params: URLSearchParams): string[] {
  const values = params
    .getAll('item')
    .flatMap(value => value.split(','))
    .map(value => value.trim())
    .filter(value => value !== '');
  return [...new Set(values)];
}

/** The key and title the board's read prints; no title when it would only repeat the key. */
function readKeyAndTitle(read: ItemRead, titles: ForgeTitles): { keyText: string; title: string } {
  const { title, titleIsKey, keyText } = itemTitle(read, titles);
  return { keyText, title: titleIsKey ? '' : title };
}

/** Where the page goes with the filter set to `keep` (none: no filter), every other param kept. */
function withFilter(pathname: string, params: URLSearchParams, keep: readonly string[]): string {
  const next = new URLSearchParams(params);
  next.delete('item');
  if (keep.length > 0) next.set('item', keep.join(','));
  const search = next.toString();
  return search === '' ? pathname : `${pathname}?${search}`;
}

/** The active `?item=` filter: what it shows, a remove link per item when several, "Show all". */
function FilterBar({ entries }: { entries: readonly FilterEntry[] }): ReactElement | null {
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  if (entries.length === 0) return null;
  const several = entries.length > 1;
  return (
    <div
      data-filter-bar
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-console-12 border border-border bg-accent-bright/10 px-4 py-3"
    >
      <span className="text-sm text-text-secondary">Showing what needs you on</span>
      <ul className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-2">
        {entries.map(entry => (
          <li
            key={entry.value}
            data-item-filter={entry.value}
            className="flex min-w-0 items-center gap-2"
          >
            <span className="font-mono text-sm text-text-primary">{entry.keyText}</span>
            {entry.title === '' ? null : (
              <span className="min-w-0 truncate text-sm text-text-secondary">{entry.title}</span>
            )}
            {entry.none ? (
              <span className="text-console-12 text-text-tertiary">nothing open</span>
            ) : null}
            {several ? (
              <Link
                aria-label={`Remove the filter for ${entry.keyText}`}
                to={withFilter(
                  pathname,
                  params,
                  entries.map(other => other.value).filter(value => value !== entry.value)
                )}
                className="rounded p-0.5 text-text-tertiary hover:bg-surface-hover hover:text-text-primary"
              >
                <X aria-hidden size={14} />
              </Link>
            ) : null}
          </li>
        ))}
      </ul>
      <Link
        data-filter-clear
        to={withFilter(pathname, params, [])}
        className="shrink-0 rounded-console-12 border border-border bg-surface px-3 py-1 text-console-12 font-medium text-text-primary hover:bg-accent-bright/20"
      >
        Show all
      </Link>
    </div>
  );
}

/**
 * A filtered value as the bar names it: from its ask, else from the board's read (which loads
 * apart from the attention list, so the bar names the item while that is still read), else as
 * the key reads. `none` once the list was read and nothing in it waits on the item.
 */
function filterEntry(
  value: string,
  from: {
    attention: RunsAttention | undefined;
    boardReads: readonly ItemRead[];
    nameOf: (ask: ItemAsk) => AskName;
    titles: ForgeTitles;
  }
): FilterEntry {
  const { attention } = from;
  const ask = attention?.asks.find(candidate => matchesItemFilter(candidate, value));
  const boardRead = from.boardReads.find(candidate => matchesItemFilter(candidate, value));
  const { keyText, title } =
    ask !== undefined
      ? from.nameOf(ask)
      : boardRead !== undefined
        ? readKeyAndTitle(boardRead, from.titles)
        : { keyText: displayItemKey(value), title: '' };
  const none = attention !== undefined && waitingCount(waitingOn(attention, [value])) === 0;
  return { value, keyText, title, none };
}

function emptyTitle(entries: readonly FilterEntry[]): string {
  return entries.length === 0
    ? 'Nothing needs you in this project.'
    : `Nothing needs you on ${entries.map(entry => entry.keyText).join(', ')}.`;
}

export function ProjectNeedsYouPage(): ReactElement {
  const { projectId = '' } = useParams<{ projectId: string }>();
  // Keyed by project: the asks answered here and the rows opened here are this project's, so
  // moving to another project's tab starts them afresh rather than carrying them over.
  return <ProjectNeedsYou key={projectId} projectId={projectId} />;
}

function ProjectNeedsYou({ projectId }: { projectId: string }): ReactElement {
  const [params] = useSearchParams();
  const { data: projects } = useEntity<Project[]>(K.projects, () => skill.listProjects());
  const project = projects?.find(candidate => candidate.id === projectId);
  const { data, error } = useProjectAttention(projectId);
  const wanted = itemFilter(params);
  const attention = data === undefined ? undefined : waitingOn(data, wanted);
  // The server already selected the project's items, so nothing here filters by project.
  const everyAsk = useItemAsks(attention);
  const itemAsks = {
    ...everyAsk,
    answered: everyAsk.answered.filter(
      ({ ask }) => wanted.length === 0 || wanted.some(value => matchesItemFilter(ask, value))
    ),
  };
  const every = useBoardItems(projectId);
  const boardReads = every.data ?? [];
  const reads = new Map(boardReads.map(read => [read.item.id, read]));
  const readOf = (ask: ItemAsk): ItemRead | undefined =>
    ask.item === undefined ? undefined : reads.get(ask.item.id);
  // Only the items with open asks and the filtered ones print a title here; asking the forge for
  // every board item costs a lookup per titleless issue on a cold server.
  const titles = useForgeTitles(projectId === '' ? null : projectId, [
    ...new Set([
      ...itemAsks.asks.flatMap(ask => readOf(ask) ?? []),
      ...boardReads.filter(read => wanted.some(value => matchesItemFilter(read, value))),
    ]),
  ]);
  /** The item as the board prints it, with its stage; without its board read, the ask's own. */
  const nameOf = (ask: ItemAsk): AskName => {
    const read = readOf(ask);
    return read === undefined
      ? askName(ask)
      : { ...readKeyAndTitle(read, titles), stage: stageOf(read) };
  };
  const entries = wanted.map(value =>
    filterEntry(value, { attention, boardReads, nameOf, titles })
  );
  return (
    <section className="flex h-full min-h-0 flex-col">
      <header className="flex flex-col gap-3 border-b border-border px-4 py-4 md:px-6">
        <div className="min-w-0">
          <h1 className="truncate text-base font-medium text-text-primary">
            {project?.name ?? 'Project'}
          </h1>
          <p role="status" className="text-xs text-text-tertiary">
            {waitingStatus(attention, error)}
          </p>
        </div>
        <ProjectViewTabs projectId={projectId} active="needs-you" />
      </header>
      <div
        data-needs-you
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-8 pt-4 md:px-6"
      >
        <FilterBar entries={entries} />
        <NeedsYouBody
          attention={attention}
          error={error}
          emptyTitle={emptyTitle(entries)}
          itemFilter={wanted}
          showProject={false}
          itemAsks={itemAsks}
          nameOf={nameOf}
          openSingleAsk={wanted.length > 0}
        />
      </div>
    </section>
  );
}
