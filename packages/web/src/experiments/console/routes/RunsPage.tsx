import { useEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ClosedCardResults } from '../components/ClosedCardResults';
import { EmptyState } from '../components/EmptyState';
import { ReadFailure } from '../components/ReadFailure';
import { FilterChips, FILTER_ORDER, type Filter } from '../components/FilterChips';
import { RUNS_VIEWS, RunsFeed, type RunsFeedProps } from '../components/RunsFeed';
import { lastPage, RunsPager } from '../components/RunsPager';
import { RunsViewControls } from '../components/RunsViewControls';
import { ProjectViewTabs } from '../components/ProjectViewTabs';
import { useKeptResults } from '../lib/action-results';
import { useBrowserPreference } from '../lib/browser-preference';
import { usePausedText } from '../lib/use-paused-text';
import { useWithQuietElsewhere } from '../lib/use-quiet-sub-runs';
import { useInstallAttention, waitingCount } from '../lib/pending-input';
import { invalidate, useEntity } from '../store/cache';
import { K, type Scope } from '../store/keys';
import { useKeymap, type Binding } from '../lib/keymap';
import * as skill from '../skills';
import { runDetailPath, type Run, type RunsTab, type RunsTabQuery } from '../primitives/run';
import type { Project } from '../primitives/project';
import { NO_STARTS } from '../primitives/start';

export function RunsPage(): ReactElement {
  const { projectId } = useParams<{ projectId?: string }>();
  const scope: Scope = projectId ?? 'all';

  // Default to `running` — where the user's attention belongs. Completed is a
  // retrospective view, not the first thing to see.
  const [filter, setFilter] = useState<Filter>('running');
  const [query, setQuery] = useState('');
  // Both remembered by this browser: an operator who prefers rows or details keeps them.
  const [view, setView] = useBrowserPreference('archon.console.runsView', RUNS_VIEWS, 'cards');
  const [details, setDetails] = useBrowserPreference(
    'archon.console.runsDetails',
    ['on', 'off'] as const,
    'off'
  );
  const searchRef = useRef<HTMLInputElement | null>(null);

  const search = usePausedText(query.trim());
  const { data, shown, counts, error, refetch, place, moveTo } = useRunsTab(scope, filter, search);

  // Scoped project (drives the DraftRunCard inside the feed when not ALL).
  // Typed as `Project | null` rather than `Project` so the ALL scope can
  // legitimately resolve to null without a `null as unknown as Project`
  // type cast hiding the truth from later readers.
  const { data: project } = useEntity<Project | null>(
    scope === 'all' ? 'noop:scope-all' : K.project(scope),
    () => (scope === 'all' ? Promise.resolve(null) : skill.getProject(scope))
  );

  const withQuiet = useWithQuietElsewhere();
  const runs = useMemo(
    () => [...(shown?.runs ?? []), ...(shown?.finished?.runs ?? [])].map(withQuiet),
    [shown, withQuiet]
  );
  useRunsRefresh(
    scope,
    runs.some(run => run.status === 'running')
  );

  const selectedRunId = useRunsKeymap(runs, setFilter, searchRef);

  const scopedProject = scope !== 'all' && project !== undefined ? project : null;
  const draftProject =
    scopedProject !== null ? { id: scopedProject.id, path: scopedProject.path } : null;

  return (
    <section className="flex h-full flex-col">
      <RunsHeader
        scope={scope}
        project={project}
        query={query}
        onQueryChange={setQuery}
        searchRef={searchRef}
      />

      {/* Status sub-tabs — their own strip; the active underline overlaps the
          hairline below (design: .subtabs). */}
      <div className="flex shrink-0 items-center gap-4 border-b border-border px-6">
        {/* Only the tabs scroll on a narrow page, so the switch stays in view.
            A box that scrolls sideways clips downward too, so it reaches one
            pixel over the hairline to hold the underline that overlaps it. */}
        <div className="-mb-px min-w-0 flex-1 overflow-x-auto pb-px">
          <FilterChips value={filter} onChange={setFilter} counts={counts} />
        </div>
        <RunsViewControls
          view={view}
          onViewChange={setView}
          expanded={details === 'on'}
          onExpandedChange={on => setDetails(on ? 'on' : 'off')}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-7.5 pb-7.5 pt-5.5">
        <SearchElsewhereHint
          search={search}
          filter={filter}
          answer={data}
          onShowAll={() => {
            setFilter('all');
          }}
        />
        {/* Keyed: a result belongs to the feed it was made in, not to the next project's. */}
        <RunsFeedBody
          key={scope}
          shown={shown}
          feedError={error}
          retryFeed={refetch}
          place={place}
          moveTo={moveTo}
          filter={filter}
          scope={scope}
          runs={runs}
          draftProject={draftProject}
          selectedRunId={selectedRunId}
          view={view}
          expanded={details === 'on'}
        />
      </div>
    </section>
  );
}

type RunsPlace = Pick<RunsTabQuery, 'offset' | 'finishedOffset' | 'refusedOffset'>;
const FIRST_PAGES: RunsPlace = { offset: 0, finishedOffset: 0, refusedOffset: 0 };

/** `place` moved back to the last page of each list that got shorter; null when all still exist. */
function withinPages(place: RunsPlace, tab: RunsTab): RunsPlace | null {
  const within = {
    offset: Math.min(place.offset, lastPage(tab.total)),
    finishedOffset: Math.min(place.finishedOffset, lastPage(tab.finished?.total ?? 0)),
    refusedOffset: Math.min(place.refusedOffset, lastPage(tab.starts.refused.total)),
  };
  const moved =
    within.offset < place.offset ||
    within.finishedOffset < place.finishedOffset ||
    within.refusedOffset < place.refusedOffset;
  return moved ? within : null;
}

/**
 * The tab's page of runs as the server lists them. `data` is the answer to exactly what is asked
 * now. While the next one loads, `counts` stay those of the same project's last answer, and
 * `shown` stays the last rows of the same tab, so neither typing nor paging empties the page and
 * no tab shows another's rows.
 */
function useRunsTab(
  scope: Scope,
  filter: Filter,
  search: string
): {
  data: RunsTab | undefined;
  shown: RunsTab | undefined;
  counts: RunsTab['counts'] | undefined;
  error: Error | undefined;
  refetch: () => void;
  place: RunsPlace;
  moveTo: (place: Partial<RunsPlace>) => void;
} {
  // Whole seconds, because the server's finish times carry no finer resolution.
  const [watchingSince] = useState(() => Math.floor(Date.now() / 1000) * 1000);
  const [paged, setPaged] = useState({ scope, filter, search, ...FIRST_PAGES });
  // Another project, tab or search starts at its first page.
  if (paged.scope !== scope || paged.filter !== filter || paged.search !== search)
    setPaged({ scope, filter, search, ...FIRST_PAGES });
  const { offset, finishedOffset, refusedOffset } = paged;

  const query: RunsTabQuery = {
    filter,
    search,
    offset,
    finishedOffset,
    refusedOffset,
    watchingSince,
  };
  const { data, error, refetch } = useEntity(K.runsTab(scope, query), () =>
    skill.listRunsTab(scope === 'all' ? undefined : scope, query)
  );
  const moveTo = (place: Partial<RunsPlace>): void => {
    setPaged(prev => ({ ...prev, ...place }));
  };
  const within = data === undefined ? null : withinPages(paged, data);
  if (within !== null) moveTo(within);

  const [last, setLast] = useState<{ scope: Scope; filter: Filter; tab: RunsTab }>();
  if (data !== undefined && data !== last?.tab) setLast({ scope, filter, tab: data });
  const kept = error === undefined && last?.scope === scope ? last : undefined;
  return {
    data,
    shown: data ?? (kept?.filter === filter ? kept.tab : undefined),
    counts: (data ?? kept?.tab)?.counts,
    error,
    refetch,
    place: paged,
    moveTo,
  };
}

const RUNS_REFRESH_MS = 30_000;

/**
 * Refetches the feed while it lists a running run. A run working inside one node sends
 * no frame the feed refetches on (see `useDashboardSSE`), and each card judges "active Nm
 * ago" and "quiet" against the feed's `last_observed_at`, so without this a healthy run
 * would turn quiet on a stale snapshot.
 */
export function useRunsRefresh(scope: Scope, hasRunning: boolean): void {
  useEffect(() => {
    if (!hasRunning) return;
    const timer = setInterval(() => {
      invalidate(K.runs(scope));
    }, RUNS_REFRESH_MS);
    return (): void => {
      clearInterval(timer);
    };
  }, [scope, hasRunning]);
}

interface SearchElsewhereHintProps {
  search: string;
  filter: Filter;
  /** The server's answer to this search in this tab, once it is there. */
  answer: RunsTab | undefined;
  onShowAll: () => void;
}

/** A search that finds nothing in the current tab says where its matches are. */
function SearchElsewhereHint({
  search,
  filter,
  answer,
  onShowAll,
}: SearchElsewhereHintProps): ReactElement | null {
  if (search === '' || filter === 'all' || answer === undefined) return null;
  // The counts follow the search and not the tab, so with no match here all of them are elsewhere.
  const elsewhere = answer.counts.all;
  const { waiting, refused } = answer.starts;
  const here = answer.total + (answer.finished?.total ?? 0) + waiting.length + refused.total;
  if (here > 0 || elsewhere === 0) return null;
  return (
    <p className="mb-4 text-console-12 text-text-secondary">
      No {filter} run matches "{search}". {elsewhere} in other tabs.{' '}
      <button type="button" onClick={onShowAll} className="underline hover:text-text-primary">
        Show all
      </button>
    </p>
  );
}

/** j/k selection over the visible runs plus the page's other shortcuts; returns the selected run id. */
function useRunsKeymap(
  runs: Run[],
  setFilter: (filter: Filter) => void,
  searchRef: RefObject<HTMLInputElement | null>
): string | null {
  const navigate = useNavigate();
  // Selection index for j/k navigation. -1 = nothing selected.
  const [selectedIndex, setSelectedIndex] = useState<number>(-1);

  // Clamp selection when the visible run set changes so j/k never lands on
  // an out-of-range index after a filter / search shrinks the list.
  useEffect(() => {
    if (selectedIndex >= runs.length) setSelectedIndex(runs.length - 1);
  }, [runs.length, selectedIndex]);

  const selectedRun = selectedIndex >= 0 ? (runs[selectedIndex] ?? null) : null;
  const selectedRunId = selectedRun?.id ?? null;

  // Scroll the selected row into view after j/k moves the index. The
  // RecentRunRow / ActiveRunCard emit a data attribute we can target.
  // CSS.escape guards against ids containing CSS-special chars (`:`, `.`,
  // etc.) — without it the selector throws SyntaxError.
  useEffect(() => {
    if (selectedRunId === null) return;
    const el = document.querySelector(`[data-run-id="${CSS.escape(selectedRunId)}"]`);
    if (el !== null) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedRunId]);

  const bindings = useMemo<readonly Binding[]>(() => {
    const filterTo = (filter: Filter): void => {
      setFilter(filter);
      setSelectedIndex(-1);
    };
    return [
      {
        keys: ['j'],
        label: 'Move down',
        run: (): void => {
          if (runs.length === 0) return;
          setSelectedIndex(i => Math.min(runs.length - 1, (i < 0 ? -1 : i) + 1));
        },
      },
      {
        keys: ['k'],
        label: 'Move up',
        run: (): void => {
          if (runs.length === 0) return;
          setSelectedIndex(i => Math.max(0, (i < 0 ? runs.length : i) - 1));
        },
      },
      {
        keys: ['g', 'g'],
        label: 'Jump to first',
        run: (): void => {
          if (runs.length > 0) setSelectedIndex(0);
        },
      },
      {
        keys: ['G'],
        label: 'Jump to last',
        run: (): void => {
          if (runs.length > 0) setSelectedIndex(runs.length - 1);
        },
      },
      {
        keys: ['Enter'],
        label: 'Open selected',
        when: (): boolean => selectedRun !== null,
        run: (): void => {
          if (selectedRun !== null) {
            navigate(runDetailPath(selectedRun));
          }
        },
      },
      {
        keys: ['Escape'],
        label: 'Clear selection',
        when: (): boolean => selectedIndex !== -1,
        run: (): void => {
          setSelectedIndex(-1);
        },
      },
      {
        keys: ['/'],
        label: 'Focus search',
        run: (): void => {
          searchRef.current?.focus();
          searchRef.current?.select();
        },
      },
      ...FILTER_ORDER.map(
        (filter, index): Binding => ({
          keys: [(index + 1).toString()],
          label: `Filter: ${filter}`,
          run: (): void => filterTo(filter),
        })
      ),
    ];
  }, [navigate, runs, selectedIndex, selectedRun, setFilter, searchRef]);
  useKeymap({ bindings });

  return selectedRunId;
}

interface RunsHeaderProps {
  scope: Scope;
  project: Project | null | undefined;
  query: string;
  onQueryChange: (query: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
}

function RunsHeader({
  scope,
  project,
  query,
  onQueryChange,
  searchRef,
}: RunsHeaderProps): ReactElement {
  const heading = scope === 'all' ? 'All projects' : (project?.name ?? 'Project');
  return (
    <header className="flex flex-col gap-3 border-b border-border px-6 py-4">
      <div className="flex items-baseline justify-between gap-4">
        <div className="min-w-0">
          <h1 className="truncate text-base font-medium text-text-primary">{heading}</h1>
          <p className="text-xs text-text-tertiary">
            {scope === 'all' ? 'Every run, across every project.' : (project?.path ?? 'Loading…')}
          </p>
        </div>
        <div className="flex h-9.5 w-75 max-w-[34vw] shrink-0 items-center gap-2 rounded-lg border bg-surface-elevated px-3 text-text-tertiary transition-colors focus-within:text-text-secondary">
          <span aria-hidden className="font-mono text-console-13 leading-none">
            ⌕
          </span>
          <input
            ref={searchRef}
            type="text"
            value={query}
            onChange={e => {
              onQueryChange(e.target.value);
            }}
            onKeyDown={e => {
              // Esc unfocuses + clears so `/` → type → esc returns control
              // to the global keymap without trapping the user in the box.
              if (e.key === 'Escape') {
                e.currentTarget.blur();
                onQueryChange('');
              }
            }}
            aria-label="Search runs"
            placeholder="Search item, input, workflow, project, run id…"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent font-mono text-console-13 text-text-primary outline-none placeholder:text-text-tertiary"
          />
        </div>
      </div>

      {scope === 'all' ? (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded border border-dashed border-border bg-surface-inset/60 px-3 py-2 text-console-12 text-text-tertiary">
          <span>Choose a project to start a run.</span>
          <WaitingLink />
        </div>
      ) : (
        <ProjectViewTabs projectId={scope} active="runs" />
      )}
    </header>
  );
}

/**
 * Where what waits is listed, with the count the rail's Needs you shows: the same read and the
 * same `waitingCount`. A paused run is still answered on its own card below.
 */
function WaitingLink(): ReactElement {
  const { data, error } = useInstallAttention();
  // A read that failed or could not cover every run is never an all-clear: the list kept from
  // before may be stale. Needs you says what is missing.
  const unsure = error !== undefined || (data?.degraded.length ?? 0) > 0;
  const count =
    data === undefined || (unsure && waitingCount(data) === 0) ? null : waitingCount(data);
  return (
    <Link
      to="/console/needs-you"
      data-waiting-link
      className={
        count === null || count === 0
          ? 'underline hover:text-text-primary'
          : 'text-warning underline hover:text-text-primary'
      }
    >
      {count === null
        ? 'Needs you'
        : count === 0
          ? 'Nothing needs you'
          : `${String(count)} waiting · Needs you`}
    </Link>
  );
}

interface RunsFeedBodyProps
  extends Omit<
    RunsFeedProps,
    | 'showProject'
    | 'recentLabel'
    | 'notice'
    | 'keep'
    | 'waiting'
    | 'refused'
    | 'afterActive'
    | 'afterRefused'
    | 'afterRecent'
  > {
  /** The answer `runs` comes from; undefined while nothing of this tab is known. */
  shown: RunsTab | undefined;
  /** The feed's load error, if it failed. */
  feedError: Error | undefined;
  /** Reads the feed again after a failure. */
  retryFeed: () => void;
  /** Which page of the tab's runs is open, of those that just finished, and of the refused starts. */
  place: RunsPlace;
  /** Opens another page of one of them. */
  moveTo: (place: Partial<RunsPlace>) => void;
  filter: Filter;
  scope: Scope;
}

/** The feed, under what was done on the active runs that have since ended. */
function RunsFeedBody(body: RunsFeedBodyProps): ReactElement {
  // Every active run, so one that the tab, the page or the search hides does not read as ended.
  // Read from the first action on: until then no result can need it.
  const [acted, setActed] = useState(false);
  const { scope } = body;
  const { data, error } = useEntity(
    K.activeRuns(scope),
    () => skill.listActiveRuns(scope === 'all' ? undefined : scope),
    { enabled: acted }
  );
  const { closed, keep, dismiss } = useKeptResults(
    new Set(data?.runs.map(run => run.id)),
    data?.askedAt
  );
  // Before the first answer nothing says which cards closed. When that read fails, every result
  // shows: one shown beside its card costs less than one that is lost.
  const known = data !== undefined || error !== undefined;
  return (
    <>
      {/* `-top-5.5` takes up the scroll area's `pt-5.5`, where cards would show above it. */}
      <ClosedCardResults
        results={known ? closed : []}
        showProject={scope === 'all'}
        onDismiss={dismiss}
        className="sticky -top-5.5 mb-4"
      />
      <RunsFeedContent
        {...body}
        keep={result => {
          setActed(true);
          keep(result);
        }}
      />
    </>
  );
}

/** What the feed counts while nothing of its tab is known. */
const NOTHING_SHOWN: Pick<RunsTab, 'total' | 'finished' | 'starts'> = {
  total: 0,
  finished: null,
  starts: NO_STARTS,
};

function RunsFeedContent({
  shown,
  feedError,
  retryFeed,
  place,
  moveTo,
  filter,
  scope,
  runs,
  draftProject,
  selectedRunId,
  view,
  expanded,
  keep,
}: RunsFeedBodyProps & Pick<RunsFeedProps, 'keep'>): ReactElement {
  const notice =
    feedError !== undefined ? (
      <ReadFailure retry={retryFeed}>Could not load runs. {feedError.message}</ReadFailure>
    ) : shown === undefined ? (
      <EmptyState title="Loading…" />
    ) : null;
  // A scoped project's draft card stays mounted beside the notice: unmounting it would
  // drop a re-run it has already read from the URL and stripped.
  if (notice !== null && draftProject === null) return notice;
  const { total, finished, starts } = shown ?? NOTHING_SHOWN;
  const { waiting, refused } = starts;
  if (runs.length + waiting.length + refused.total === 0 && draftProject === null) {
    return (
      <EmptyState
        title={emptyFeedTitle(filter)}
        hint={scope === 'all' ? 'Start one from a project.' : undefined}
      />
    );
  }
  const pager = (
    <RunsPager
      label={filter === 'running' ? 'Pages of active runs' : 'Pages of runs'}
      offset={place.offset}
      total={total}
      onMove={next => {
        moveTo({ offset: next });
      }}
    />
  );
  return (
    <RunsFeed
      runs={runs}
      waiting={waiting}
      refused={refused.starts}
      showProject={scope === 'all'}
      draftProject={draftProject}
      selectedRunId={selectedRunId}
      recentLabel={filter === 'running' ? 'Finished recently' : 'Recent'}
      view={view}
      expanded={expanded}
      notice={notice}
      keep={keep}
      afterActive={filter === 'running' ? pager : null}
      afterRefused={
        <RunsPager
          label="Pages of refused starts"
          offset={place.refusedOffset}
          total={refused.total}
          onMove={next => {
            moveTo({ refusedOffset: next });
          }}
        />
      }
      afterRecent={
        filter === 'running' ? (
          <RunsPager
            label="Pages of finished runs"
            offset={place.finishedOffset}
            total={finished?.total ?? 0}
            onMove={next => {
              moveTo({ finishedOffset: next });
            }}
          />
        ) : (
          pager
        )
      }
    />
  );
}

function emptyFeedTitle(filter: Filter): string {
  if (filter === 'running') return 'Nothing running right now.';
  if (filter === 'all') return 'No runs yet.';
  return `No ${filter} runs.`;
}
