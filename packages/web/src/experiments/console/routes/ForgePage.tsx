import {
  Bug,
  Check,
  CircleDot,
  ExternalLink,
  Eye,
  GitBranch,
  GitFork,
  GitMerge,
  GitPullRequest,
  type LucideIcon,
  Play,
  RefreshCw,
  Star,
  Tag,
  UserRound,
} from 'lucide-react';
import { type ReactElement, useState } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import { EmptyState } from '../components/EmptyState';
import { ForgeIcon } from '../components/ForgeIcon';
import { ProjectViewTabs } from '../components/ProjectViewTabs';
import { formatDateTime, relativeTime } from '../lib/format';
import {
  useForgeRefresh,
  useProjectForge,
  type ForgeItem,
  type ForgeOverview,
  type ForgeProject,
} from '../lib/project-forge';
import { rerunPath } from '../lib/rerun';
import type { Project } from '../primitives/project';
import type { Workflow } from '../primitives/workflow';
import * as skill from '../skills';
import type { ProjectForge } from '../skills/forge';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';

type Stats = ForgeOverview['stats'];
type Stat = NonNullable<Stats[keyof Stats]>;

/** The project's workflows, which decide the Review and Ship actions, and their read's failure. */
interface ProjectWorkflows {
  list: readonly Workflow[];
  /** Set when the list could not be read, so no action can be offered. */
  failure: Error | undefined;
  retry: () => void;
}

/**
 * The workflow each row's action starts, and the input that takes the item. The draft card
 * falls back to another workflow when the project lacks the one a link names, and drops an
 * input the workflow does not declare, so an action is offered only when the project's
 * workflow of that name declares that input.
 */
const ITEM_ACTIONS = {
  pr: { label: 'Review', workflow: 'archon-review', input: 'scope' },
  issue: { label: 'Ship', workflow: 'archon-ship', input: 'target' },
} as const;
type ItemAction = (typeof ITEM_ACTIONS)[keyof typeof ITEM_ACTIONS];

function takesItem(workflows: readonly Workflow[], action: ItemAction): boolean {
  return workflows.some(
    workflow =>
      workflow.name === action.workflow &&
      workflow.inputs.some(input => input.name === action.input)
  );
}

/** `/console/p/:projectId/forge`: the project's repository on its forge. */
export function ForgePage(): ReactElement {
  const { projectId = '' } = useParams<{ projectId: string }>();
  const { data: project } = useEntity<Project>(K.project(projectId), () =>
    skill.getProject(projectId)
  );
  const forge = useProjectForge(projectId);
  // Read beside the forge, not after it: a row whose action has not loaded yet looks like
  // a row that has none.
  const listed = useEntity(
    project === undefined ? 'noop:forge-workflows' : K.workflows(project.path),
    () => (project === undefined ? Promise.resolve(undefined) : skill.listWorkflows(project.path))
  );
  if (forge.data?.kind === 'none') return <Navigate to={`/console/p/${projectId}`} replace />;
  return (
    <section className="flex h-full flex-col">
      <header className="flex flex-col gap-3 border-b border-border px-6 py-4">
        <h1 className="truncate text-base font-medium text-text-primary">
          {project?.name ?? 'Project'}
        </h1>
        <ProjectViewTabs projectId={projectId} active="forge" />
      </header>
      <div className="flex-1 overflow-y-auto px-4 pb-7.5 pt-5.5 md:px-7.5">
        <ForgeBody
          projectId={projectId}
          workflows={{
            list: listed.data?.workflows ?? [],
            failure: listed.data === undefined ? listed.error : undefined,
            retry: listed.refetch,
          }}
          forge={forge.data}
          error={forge.error}
        />
      </div>
    </section>
  );
}

function ForgeBody({
  projectId,
  workflows,
  forge,
  error,
}: {
  projectId: string;
  workflows: ProjectWorkflows;
  forge: Exclude<ProjectForge, { kind: 'none' }> | undefined;
  error: Error | undefined;
}): ReactElement {
  const tryAgain = <TryAgain projectId={projectId} />;
  if (forge === undefined)
    return error === undefined ? (
      <EmptyState title="Loading the repository…" />
    ) : (
      <EmptyState
        title="The repository could not be loaded"
        hint={error.message}
        action={tryAgain}
      />
    );
  if (forge.kind === 'unresolved')
    return (
      <EmptyState
        title={`Archon could not tell which forge serves this project (${forge.error.kind})`}
        hint={forge.error.message}
        action={tryAgain}
      />
    );
  if (forge.overview.status === 'failed') {
    const { error: failure, remedy } = forge.overview;
    return (
      <EmptyState
        title={`${forge.forge.name} could not be read (${failure.kind})`}
        hint={failure.message}
        action={
          <div className="flex flex-col items-center gap-3">
            {remedy === undefined ? null : <p className="text-xs text-text-secondary">{remedy}</p>}
            {tryAgain}
          </div>
        }
      />
    );
  }
  return (
    <ForgeOverviewView
      projectId={projectId}
      workflows={workflows}
      forge={forge}
      overview={forge.overview.value}
      syncedAt={forge.overview.syncedAt}
      rereadError={error}
    />
  );
}

/**
 * Reads the forge again. The server does not keep a failed read, so reading again is the
 * repair for a failure that has passed.
 */
function TryAgain({ projectId }: { projectId: string }): ReactElement {
  const { refreshing, refresh } = useForgeRefresh(projectId);
  return (
    <button
      type="button"
      onClick={refresh}
      aria-disabled={refreshing}
      aria-busy={refreshing}
      className="rounded border border-border px-2.5 py-1 text-console-12 text-text-primary hover:bg-surface-hover aria-disabled:opacity-50"
    >
      {refreshing ? 'Trying again…' : 'Try again'}
    </button>
  );
}

function ForgeOverviewView({
  projectId,
  workflows,
  forge,
  overview,
  syncedAt,
  rereadError,
}: {
  projectId: string;
  workflows: ProjectWorkflows;
  forge: ForgeProject;
  overview: ForgeOverview;
  syncedAt: string;
  rereadError: Error | undefined;
}): ReactElement {
  const you = overview.actor === undefined ? 'you' : `@${overview.actor.login}`;
  const days = Math.round((Date.parse(syncedAt) - Date.parse(overview.since)) / 86_400_000);
  const hasSide = sideFlows(overview.stats).length > 0 || openNow(overview.stats).length > 0;
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4.5">
      <div className="flex flex-col gap-2">
        <RepoHeader projectId={projectId} forge={forge} overview={overview} syncedAt={syncedAt} />
        {rereadError === undefined ? null : (
          <p role="alert" className="text-console-11 text-error">
            The repository could not be read again, so this is still the read from the time above:{' '}
            {rereadError.message}
          </p>
        )}
      </div>
      <div>
        <h2 className="text-xl font-semibold text-text-primary">
          What's waiting on {forge.forge.name}
        </h2>
        <p className="text-console-13 text-text-secondary">
          The lists that need someone, {you} first. Each card opens that exact list.
        </p>
      </div>
      <AttentionCards forgeName={forge.forge.name} stats={overview.stats} you={you} />
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          {workflows.failure === undefined ? null : (
            <div role="alert" className="flex flex-wrap items-center gap-3">
              <p className="min-w-0 text-console-12 text-error">
                The project's workflows could not be listed, so Review and Ship are not offered:{' '}
                {workflows.failure.message}
              </p>
              <button
                type="button"
                onClick={workflows.retry}
                className="rounded border border-border px-2.5 py-1 text-console-12 text-text-primary hover:bg-surface-hover"
              >
                Try again
              </button>
            </div>
          )}
          <ActivityFeed overview={overview} projectId={projectId} workflows={workflows.list} />
        </div>
        {hasSide ? <SideColumn stats={overview.stats} days={days} /> : null}
      </div>
    </div>
  );
}

const external = { target: '_blank', rel: 'noreferrer' } as const;

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const formatCompact = (n: number): string => compact.format(n).toLowerCase();
const formatCount = (n: number): string => n.toLocaleString('en-US');

const CHIP =
  'inline-flex items-center gap-1.5 rounded-full border border-border bg-surface/70 px-2.5 py-0.5 text-console-11 text-text-secondary';
const CHIP_VALUE = 'font-semibold tabular-nums text-text-primary';
const MAGENTA = 'text-[color:var(--brand-magenta-2)]';
// A border colour needs `!`: theme.css sets every console border colour outside a cascade
// layer, which beats Tailwind's layered utilities.
const ACCENT_RING = 'border-[color:var(--accent-ring)]!';
const HEADING = 'text-console-11 font-semibold uppercase tracking-wider text-text-tertiary';
const BOX = 'grid gap-2.5 rounded-console-12 border border-border bg-surface-elevated p-3.5';

function RepoHeader({
  projectId,
  forge,
  overview,
  syncedAt,
}: {
  projectId: string;
  forge: ForgeProject;
  overview: ForgeOverview;
  syncedAt: string;
}): ReactElement {
  const refresh = useForgeRefresh(projectId);
  const release = overview.latest_release;
  return (
    <div className="relative flex flex-wrap items-center gap-4.5 overflow-hidden rounded-console-16 border border-border-bright! bg-surface-elevated bg-[image:var(--brand-gradient-soft)] px-5 py-4.5">
      <span aria-hidden className="brand-bar pointer-events-none absolute inset-x-0 top-0 h-0.5" />
      <span className="brand-bar grid size-11 shrink-0 place-items-center rounded-xl text-white shadow-[0_8px_24px_-10px_var(--brand-magenta)]">
        <ForgeIcon icon={forge.forge.icon} className="size-6" />
      </span>
      <div className="min-w-65 flex-1">
        <a
          href={overview.url}
          {...external}
          className="inline-flex items-center gap-1.5 text-console-18 font-semibold tracking-tight text-text-primary hover:text-accent-bright"
        >
          {overview.name}
          <ExternalLink aria-hidden className="size-3.5 text-text-tertiary" />
        </a>
        {overview.description ? (
          <p className="mt-0.5 max-w-160 text-console-13 text-text-secondary">
            {overview.description}
          </p>
        ) : null}
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {overview.stars === undefined ? null : (
            <span className={CHIP} title={`${formatCount(overview.stars)} stars`}>
              <Star aria-hidden className="size-3" />
              <b className={CHIP_VALUE}>{formatCompact(overview.stars)}</b> stars
            </span>
          )}
          {overview.forks === undefined ? null : (
            <span className={CHIP} title={`${formatCount(overview.forks)} forks`}>
              <GitFork aria-hidden className="size-3" />
              <b className={CHIP_VALUE}>{formatCompact(overview.forks)}</b> forks
            </span>
          )}
          {release === undefined ? null : release === null ? (
            <span className={`${CHIP} ${ACCENT_RING}`}>
              <Tag aria-hidden className="size-3" />
              No release yet
            </span>
          ) : (
            <a
              href={release.url}
              {...external}
              className={`${CHIP} ${ACCENT_RING} hover:text-text-primary`}
            >
              <Tag aria-hidden className="size-3" />
              latest <b className={`font-semibold ${MAGENTA}`}>{release.name}</b>
            </a>
          )}
          {overview.default_branch === undefined ? null : (
            <span className={CHIP} title="Default branch">
              <GitBranch aria-hidden className="size-3" />
              <b className={CHIP_VALUE}>{overview.default_branch}</b>
            </span>
          )}
        </div>
      </div>
      <div className="flex flex-col items-start gap-2 sm:items-end">
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={refresh.refresh}
            aria-disabled={refresh.refreshing}
            aria-busy={refresh.refreshing}
            title={`Read the repository from ${forge.forge.name} again`}
            className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-console-12 font-medium text-text-secondary hover:bg-surface-hover hover:text-text-primary aria-disabled:opacity-50"
          >
            <RefreshCw aria-hidden className="size-3.5" />
            {refresh.refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
          <a
            href={overview.url}
            {...external}
            className="brand-bar inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-console-12 font-semibold text-white shadow-[0_6px_18px_-8px_var(--brand-magenta)] hover:brightness-110"
          >
            <ForgeIcon icon={forge.forge.icon} className="size-3.5" />
            Open on {forge.forge.name}
          </a>
        </div>
        <p
          aria-live="polite"
          className="flex items-center gap-1.5 text-console-11 text-text-tertiary"
        >
          <span
            aria-hidden
            className="size-1.5 rounded-full bg-success shadow-[0_0_0_3px_var(--success-soft)]"
          />
          Synced {formatDateTime(syncedAt)} · {forge.plugin.name} {forge.plugin.version}
        </p>
      </div>
    </div>
  );
}

type Tone = 'plain' | 'clear' | 'you' | 'bad' | 'warn';

const QUIET_CARD = 'border-border bg-surface-elevated';
const TONES: Record<Tone, { card: string; icon: string; count: string; cta: string }> = {
  plain: {
    card: QUIET_CARD,
    icon: 'bg-surface-bright text-text-secondary',
    count: 'text-text-primary',
    cta: 'text-text-secondary',
  },
  clear: {
    card: QUIET_CARD,
    icon: 'bg-[color:var(--success-soft)] text-success',
    count: 'text-success',
    cta: 'text-text-secondary',
  },
  you: {
    card: `${ACCENT_RING} bg-surface-elevated bg-[image:linear-gradient(160deg,var(--accent-soft),transparent_60%)]`,
    icon: 'brand-bar text-white',
    count: 'text-text-primary',
    cta: MAGENTA,
  },
  bad: {
    card: QUIET_CARD,
    icon: 'bg-[color:var(--error-soft)] text-error',
    count: 'text-error',
    cta: 'text-text-secondary',
  },
  warn: {
    card: QUIET_CARD,
    icon: 'bg-[color:var(--warning-soft)] text-warning',
    count: 'text-warning',
    cta: 'text-text-secondary',
  },
};

interface Attention {
  label: string;
  Icon: LucideIcon;
  stat: Stat;
  tone: Tone;
  why: string;
  cta: string;
  note?: string;
}

function attentionCards(forgeName: string, stats: Stats, you: string): Attention[] {
  const cards: Attention[] = [];
  const review = stats.prs_review_requested_from_actor;
  if (review !== undefined)
    cards.push({
      label: 'Review requested from you',
      Icon: Eye,
      stat: review,
      ...(review.count === 0
        ? { tone: 'clear', why: 'No pull/merge request is waiting on your review.' }
        : { tone: 'plain', why: `Pull/merge requests waiting on a review from ${you}.` }),
      cta: 'Open your review list',
    });
  if (stats.issues_assigned_to_actor !== undefined)
    cards.push({
      label: 'Assigned to you',
      Icon: UserRound,
      stat: stats.issues_assigned_to_actor,
      tone: 'you',
      why: `Open issues with ${you} as assignee.`,
      cta: 'Open your issues',
    });
  if (stats.issues_bugs !== undefined)
    cards.push({
      label: 'Open bugs',
      Icon: Bug,
      stat: stats.issues_bugs,
      tone: 'bad',
      why: `Issues ${forgeName} classifies as bugs.`,
      cta: 'Open bug list',
    });
  const unlabeled = stats.issues_unlabeled;
  if (unlabeled !== undefined) {
    const open = stats.issues_open?.count;
    cards.push({
      label: 'Without a label',
      Icon: Tag,
      stat: unlabeled,
      tone: 'warn',
      why: 'Not triaged yet: no label on them.',
      cta: 'Open triage list',
      // With no open issue there is none unlabeled either, and no share to show.
      ...(open === undefined || open === 0
        ? {}
        : { note: `${share(unlabeled.count, open)}% of open` }),
    });
  }
  return cards;
}

/** The lists that need someone, as cards. A stat the forge does not report has no card. */
function AttentionCards({
  forgeName,
  stats,
  you,
}: {
  forgeName: string;
  stats: Stats;
  you: string;
}): ReactElement | null {
  const cards = attentionCards(forgeName, stats, you);
  if (cards.length === 0) return null;
  return (
    <div className="grid grid-cols-1 gap-2.5 min-[640px]:grid-cols-2 min-[1180px]:grid-cols-4">
      {cards.map(({ label, Icon, stat, tone, why, cta, note }) => {
        const style = TONES[tone];
        return (
          <a
            key={label}
            href={stat.url}
            {...external}
            className={`flex flex-col gap-2.5 rounded-console-12 border p-3.5 hover:border-border-bright! ${style.card}`}
          >
            <span className="flex items-center gap-2 text-console-12 font-medium text-text-secondary">
              <span
                className={`grid size-6.5 shrink-0 place-items-center rounded-md ${style.icon}`}
              >
                <Icon aria-hidden className="size-3.5" />
              </span>
              {label}
            </span>
            <span className="flex items-baseline gap-1.5">
              <span
                className={`text-3xl font-semibold leading-none tracking-tight tabular-nums ${style.count}`}
              >
                {formatCount(stat.count)}
              </span>
              {note === undefined ? null : (
                <span className="text-console-11 font-medium text-text-tertiary">{note}</span>
              )}
            </span>
            <span className="min-h-8.5 text-console-11 text-text-tertiary">{why}</span>
            <span
              className={`mt-auto inline-flex items-center gap-1.25 text-console-12 font-semibold ${style.cta}`}
            >
              {cta}
              <ExternalLink aria-hidden className="size-3" />
            </span>
          </a>
        );
      })}
    </div>
  );
}

type FeedFilter = 'all' | ForgeItem['kind'];

/** The open pull/merge requests and issues the forge reports, newest update first, in one list. */
function ActivityFeed({
  overview,
  projectId,
  workflows,
}: {
  overview: ForgeOverview;
  projectId: string;
  workflows: readonly Workflow[];
}): ReactElement | null {
  const [filter, setFilter] = useState<FeedFilter>('all');
  const { pull_requests: prs, issues, stats } = overview;
  if (prs === undefined && issues === undefined) return null;
  const segments: { filter: FeedFilter; label: string; count: Stat | undefined }[] = [
    { filter: 'all', label: 'All', count: undefined },
  ];
  if (prs !== undefined)
    segments.push({ filter: 'pr', label: 'Pull/merge requests', count: stats.prs_open });
  if (issues !== undefined)
    segments.push({ filter: 'issue', label: 'Issues', count: stats.issues_open });
  // A refresh can drop the list the chosen segment showed; "None open" would then be false.
  const shown = segments.some(segment => segment.filter === filter) ? filter : 'all';
  const items = [...(prs ?? []), ...(issues ?? [])]
    .filter(item => shown === 'all' || item.kind === shown)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className={HEADING}>Newest activity</h2>
        <div
          role="group"
          aria-label="Show"
          className="inline-flex gap-0.5 rounded-md border border-border bg-surface-inset p-0.5"
        >
          {segments.map(segment => (
            <button
              key={segment.filter}
              type="button"
              aria-pressed={shown === segment.filter}
              onClick={() => {
                setFilter(segment.filter);
              }}
              className="rounded px-2.25 py-0.5 text-console-11 font-medium text-text-tertiary hover:text-text-primary aria-pressed:bg-surface-elevated aria-pressed:text-text-primary"
            >
              {segment.label}
              {segment.count === undefined ? null : ` ${formatCount(segment.count.count)}`}
            </button>
          ))}
        </div>
      </div>
      {items.length === 0 ? (
        <p className="text-console-12 text-text-tertiary">None open.</p>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-console-12 border border-border bg-surface-elevated">
          {items.map(item => (
            <ItemRow
              key={`${item.kind}-${item.ref.number.toString()}`}
              item={item}
              projectId={projectId}
              workflows={workflows}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

const ITEM_KINDS = {
  pr: {
    name: 'Pull/merge request',
    Icon: GitPullRequest,
    tint: 'bg-[color:var(--success-soft)] text-success',
  },
  issue: {
    name: 'Issue',
    Icon: CircleDot,
    tint: 'bg-[color:var(--running-soft)] text-[color:var(--running)]',
  },
} as const;

function ItemRow({
  item,
  projectId,
  workflows,
}: {
  item: ForgeItem;
  projectId: string;
  workflows: readonly Workflow[];
}): ReactElement {
  const action = ITEM_ACTIONS[item.kind];
  const kind = ITEM_KINDS[item.kind];
  const meta: ReactElement[] = [
    <span key="number" className="font-mono">
      #{item.ref.number}
    </span>,
  ];
  if (item.author?.login) meta.push(<span key="author">{item.author.login}</span>);
  meta.push(<span key="updated">updated {relativeTime(item.updatedAt)}</span>);
  if (item.is_draft === true)
    meta.push(
      <span key="draft" className="rounded border border-border px-1.5 text-text-secondary">
        Draft
      </span>
    );
  for (const label of item.labels ?? [])
    meta.push(
      <span
        key={`label-${label}`}
        className={`rounded-full px-1.5 ${label.toLowerCase() === 'bug' ? 'bg-[color:var(--error-soft)] text-error' : 'bg-surface-bright text-text-secondary'}`}
      >
        {label}
      </span>
    );
  return (
    <li className="flex items-center gap-3 px-3.5 py-2.75 hover:bg-surface-hover">
      <span className={`grid size-7 shrink-0 place-items-center rounded-lg ${kind.tint}`}>
        <kind.Icon aria-hidden className="size-3.5" />
        <span className="sr-only">{kind.name}</span>
      </span>
      <div className="min-w-0 flex-1">
        <a
          href={item.url}
          {...external}
          title={item.title}
          className="block truncate text-console-13 font-medium text-text-primary hover:text-accent-bright"
        >
          {item.title}
        </a>
        <div className="mt-px flex flex-wrap items-center gap-1.5 text-console-11 text-text-tertiary">
          {meta.flatMap((part, index) =>
            index === 0
              ? [part]
              : [
                  <span key={`dot-${part.key ?? ''}`} aria-hidden>
                    ·
                  </span>,
                  part,
                ]
          )}
        </div>
      </div>
      {takesItem(workflows, action) ? (
        <Link
          to={rerunPath({
            projectId,
            workflow: action.workflow,
            userMessage: '',
            suppliedInputs: { [action.input]: item.url },
          })}
          title={`Start ${action.workflow} on #${item.ref.number.toString()}`}
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border ${ACCENT_RING} bg-[color:var(--accent-soft)] px-2.5 py-1 text-console-12 font-semibold ${MAGENTA} hover:text-text-primary`}
        >
          <Play aria-hidden className="size-3" />
          {action.label}
        </Link>
      ) : null}
    </li>
  );
}

/** Work finished in the window, beside what is still open of the same kind. */
function sideFlows(stats: Stats) {
  return [
    {
      label: 'Pull/merge requests merged',
      Icon: GitMerge,
      finished: stats.prs_merged_since,
      open: stats.prs_open,
    },
    {
      label: 'Issues closed',
      Icon: Check,
      finished: stats.issues_closed_since,
      open: stats.issues_open,
    },
  ].flatMap(({ finished, ...flow }) => (finished === undefined ? [] : [{ ...flow, finished }]));
}

function openNow(stats: Stats): { label: string; stat: Stat }[] {
  return (
    [
      ['Issues', stats.issues_open],
      ['Pull/merge requests', stats.prs_open],
      ['Drafts', stats.prs_draft],
    ] as const
  ).flatMap(([label, stat]) => (stat === undefined ? [] : [{ label, stat }]));
}

/** Recent throughput and what is open now, for the stats the forge reports. */
function SideColumn({ stats, days }: { stats: Stats; days: number }): ReactElement {
  const flows = sideFlows(stats);
  const open = openNow(stats);
  return (
    <aside className="grid shrink-0 gap-3 lg:w-70">
      {flows.length === 0 ? null : (
        <div className={BOX}>
          <h2 className={HEADING}>Last {days.toString()} days</h2>
          <div className="grid gap-2">
            {flows.map(flow => (
              <div
                key={flow.label}
                className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-1 text-console-12 text-text-secondary"
              >
                <span className="inline-flex items-center gap-1.5">
                  <flow.Icon aria-hidden className="size-3" />
                  {flow.label}
                </span>
                <StatLink stat={flow.finished} label={flow.label} className="font-semibold" />
                {flow.open === undefined ? null : (
                  <span
                    aria-hidden
                    className="col-span-2 h-1.5 overflow-hidden rounded-full bg-surface-bright"
                  >
                    <span
                      className="block h-full rounded-full bg-success"
                      style={{
                        width: `${share(flow.finished.count, flow.finished.count + flow.open.count)}%`,
                      }}
                    />
                  </span>
                )}
              </div>
            ))}
          </div>
          {flows.some(flow => flow.open !== undefined && flow.finished.count > 0) ? (
            <p className="text-console-11 text-text-tertiary">
              Bar: share of each week's work finished, against what is still open.
            </p>
          ) : null}
        </div>
      )}
      {open.length === 0 ? null : (
        <div className={BOX}>
          <h2 className={HEADING}>Open now</h2>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-console-12">
            {open.map(({ label, stat }) => (
              <div key={label} className="contents">
                <dt className="text-text-tertiary">{label}</dt>
                <dd className="text-right">
                  <StatLink
                    stat={stat}
                    label={`Open ${label.toLowerCase()}`}
                    className="font-mono"
                  />
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </aside>
  );
}

/** `part` as a whole percentage of `whole`; zero when `whole` is. */
function share(part: number, whole: number): string {
  return whole === 0 ? '0' : Math.round((part / whole) * 100).toString();
}

function StatLink({
  stat,
  label,
  className,
}: {
  stat: Stat;
  label: string;
  className: string;
}): ReactElement {
  return (
    <a
      href={stat.url}
      {...external}
      title={`${label}: open this list`}
      className={`tabular-nums text-text-primary hover:text-accent-bright ${className}`}
    >
      {formatCount(stat.count)}
    </a>
  );
}
