import { useEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ClosedCardResults } from '../components/ClosedCardResults';
import { EmptyState } from '../components/EmptyState';
import { ReadFailure } from '../components/ReadFailure';
import { FilterChips, FILTER_ORDER, type Filter } from '../components/FilterChips';
import { isActive, RUNS_VIEWS, RunsFeed, type RunsFeedProps } from '../components/RunsFeed';
import { RunsViewControls } from '../components/RunsViewControls';
import { ProjectViewTabs } from '../components/ProjectViewTabs';
import { useKeptResults } from '../lib/action-results';
import { useBrowserPreference } from '../lib/browser-preference';
import { useWithQuietElsewhere } from '../lib/use-quiet-sub-runs';
import { waitingCount } from '../lib/pending-input';
import { invalidate, useEntity } from '../store/cache';
import { K, type Scope } from '../store/keys';
import { useKeymap, type Binding } from '../lib/keymap';
import * as skill from '../skills';
import { runDetailPath, type Run } from '../primitives/run';
import { ensureUtc } from '../lib/format';
import type { RunCounts } from '../skills/runs';
import type { Project } from '../primitives/project';

interface FeedData {
  /** When the read was sent, on the clock of `performance.now()`. */
  askedAt: number;
  runs: Run[];
  counts: RunCounts;
  total: number;
}

/**
 * The runs a tab shows. The Running tab also keeps a run that finished after
 * `watchingSince` (when this page opened), because a short run can finish before the
 * feed first loads it: without that, starting one leaves the tab empty and the only
 * sign of it is a counter on another tab.
 */
export function filterRuns(
  runs: Run[],
  filter: Filter,
  query: string,
  watchingSince: number
): Run[] {
  const q = query.trim().toLowerCase();
  return runs.filter(r => {
    if (filter !== 'all' && r.status !== filter) {
      const finishedWhileWatching =
        filter === 'running' &&
        r.finishedAt !== null &&
        new Date(ensureUtc(r.finishedAt)).getTime() >= watchingSince;
      if (!finishedWhileWatching) return false;
    }
    if (q.length === 0) return true;
    return (
      (r.itemTitle ?? '').toLowerCase().includes(q) ||
      (r.itemKey ?? '').toLowerCase().includes(q) ||
      r.userMessage.toLowerCase().includes(q) ||
      r.workflow.toLowerCase().includes(q) ||
      (r.projectName ?? '').toLowerCase().includes(q) ||
      r.id.toLowerCase().startsWith(q)
    );
  });
}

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

  const { data, loading, error, refetch } = useEntity<FeedData>(K.runs(scope), () =>
    skill.listRuns(scope === 'all' ? {} : { codebaseId: scope })
  );

  // Scoped project (drives the DraftRunCard inside the feed when not ALL).
  // Typed as `Project | null` rather than `Project` so the ALL scope can
  // legitimately resolve to null without a `null as unknown as Project`
  // type cast hiding the truth from later readers.
  const { data: project } = useEntity<Project | null>(
    scope === 'all' ? 'noop:scope-all' : K.project(scope),
    () => (scope === 'all' ? Promise.resolve(null) : skill.getProject(scope))
  );

  const withQuiet = useWithQuietElsewhere();
  const allRuns = useMemo(() => (data?.runs ?? []).map(withQuiet), [data, withQuiet]);
  useRunsRefresh(
    scope,
    allRuns.some(run => run.status === 'running')
  );

  // Whole seconds, because the server's finish times carry no finer resolution.
  const [watchingSince] = useState(() => Math.floor(Date.now() / 1000) * 1000);
  const runs = useMemo(
    () => filterRuns(allRuns, filter, query, watchingSince),
    [allRuns, filter, query, watchingSince]
  );

  // Runs the search matches in any tab, for the hint under an empty filtered result.
  const elsewhere = useMemo(
    () => filterRuns(allRuns, 'all', query, watchingSince).length,
    [allRuns, query, watchingSince]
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
          <FilterChips value={filter} onChange={setFilter} counts={data?.counts} />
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
          query={query}
          filter={filter}
          shown={runs.length}
          inAll={elsewhere}
          onShowAll={() => {
            setFilter('all');
          }}
        />
        {/* Keyed: a result belongs to the feed it was made in, not to the next project's. */}
        <RunsFeedBody
          key={scope}
          feed={data}
          feedError={error}
          retryFeed={refetch}
          loading={loading}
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
  query: string;
  filter: Filter;
  /** Runs the search matches in the current tab. */
  shown: number;
  /** Runs the search matches across every tab. */
  inAll: number;
  onShowAll: () => void;
}

/** A search that finds nothing in the current tab says where its matches are. */
function SearchElsewhereHint({
  query,
  filter,
  shown,
  inAll,
  onShowAll,
}: SearchElsewhereHintProps): ReactElement | null {
  if (query.trim() === '' || filter === 'all' || shown > 0 || inAll === 0) return null;
  return (
    <p className="mb-4 text-console-12 text-text-secondary">
      No {filter} run matches "{query.trim()}". {inAll} in other tabs.{' '}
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
  const { data, error } = useEntity<skill.RunsAttention>(K.railAttention, () =>
    skill.listRunsNeedingAttention()
  );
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
  extends Omit<RunsFeedProps, 'showProject' | 'recentLabel' | 'notice' | 'keep'> {
  /** The feed as last read, before the tab and the search narrow it to `runs`. */
  feed: FeedData | undefined;
  /** The feed's load error, if it failed. */
  feedError: Error | undefined;
  /** Reads the feed again after a failure. */
  retryFeed: () => void;
  loading: boolean;
  filter: Filter;
  scope: Scope;
}

/** The feed, under what was done on the active runs that have since ended. */
function RunsFeedBody({ feed, ...body }: RunsFeedBodyProps): ReactElement {
  // Every tab's, so a run the tab or the search hides does not read as ended.
  const active = new Set(feed?.runs.filter(isActive).map(run => run.id));
  const { closed, keep, dismiss } = useKeptResults(active, feed?.askedAt);
  return (
    <>
      {/* `-top-5.5` takes up the scroll area's `pt-5.5`, where cards would show above it. */}
      <ClosedCardResults
        results={closed}
        showProject={body.scope === 'all'}
        onDismiss={dismiss}
        className="sticky -top-5.5 mb-4"
      />
      <RunsFeedContent {...body} keep={keep} />
    </>
  );
}

function RunsFeedContent({
  feedError,
  retryFeed,
  loading,
  filter,
  scope,
  runs,
  draftProject,
  selectedRunId,
  view,
  expanded,
  keep,
}: Omit<RunsFeedBodyProps, 'feed'> & Pick<RunsFeedProps, 'keep'>): ReactElement {
  const notice =
    feedError !== undefined ? (
      <ReadFailure retry={retryFeed}>Could not load runs. {feedError.message}</ReadFailure>
    ) : loading ? (
      <EmptyState title="Loading…" />
    ) : null;
  // A scoped project's draft card stays mounted beside the notice: unmounting it would
  // drop a re-run it has already read from the URL and stripped.
  if (notice !== null && draftProject === null) return notice;
  if (runs.length === 0 && draftProject === null) {
    return (
      <EmptyState
        title={emptyFeedTitle(filter)}
        hint={scope === 'all' ? 'Start one from a project.' : undefined}
      />
    );
  }
  return (
    <RunsFeed
      runs={runs}
      showProject={scope === 'all'}
      draftProject={draftProject}
      selectedRunId={selectedRunId}
      recentLabel={filter === 'running' ? 'Finished recently' : 'Recent'}
      view={view}
      expanded={expanded}
      notice={notice}
      keep={keep}
    />
  );
}

function emptyFeedTitle(filter: Filter): string {
  if (filter === 'running') return 'Nothing running right now.';
  if (filter === 'all') return 'No runs yet.';
  return `No ${filter} runs.`;
}
