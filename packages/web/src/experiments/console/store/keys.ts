/** Centralized cache key constructors. Refactoring key shape = one file. */

import type { RunsTabQuery } from '../primitives/run';

/** A scope is either the literal 'all' or a project id. Encoded as a string. */
export type Scope = string;
export const ALL_SCOPE = 'all';

export const scopeKey = (scope: Scope): string =>
  scope === ALL_SCOPE ? 'all' : `project:${scope}`;

const runs = (scope: Scope): string => `runs:${scopeKey(scope)}`;

const ATTENTION = 'attention';
const PACKS = 'packs';
const PLUGINS = 'plugins';
const PLUGIN_MARKETPLACE = 'plugin-marketplace';

export const K = {
  projects: 'projects' as const,
  project: (id: string): string => `project:${id}`,
  /** A project's merged config; under `project`, so whatever refetches the project refetches it too. */
  projectConfig: (id: string): string => `project:${id}:config`,
  /**
   * Everything read from the installed workflow packs, to read it all again when a pack
   * changes: a key for such a read goes under this prefix.
   */
  packs: PACKS,
  /** A project's workflow list; under `packs`, which bring workflows to every project. */
  workflows: (cwd: string): string => `${PACKS}:workflows:${cwd}`,
  /**
   * The install's attention list, which the rail reads on every page. Outside `runs`, so node
   * and iteration events do not refetch it (`lib/changes.ts` says what does).
   */
  attention: ATTENTION,
  /**
   * One project's attention list as the server selects it; under `attention`, so whatever
   * refetches the install's list refetches it too.
   */
  projectAttention: (projectId: string): string => `${ATTENTION}:project:${projectId}`,
  /**
   * Every item of a project: the board's columns, decision strip, work orders, Merged column and
   * Table and the overview's numbers all read it. Run and attention events refetch `board:*`.
   */
  boardOrders: (projectId: string): string => `board:${projectId}:orders`,
  /**
   * The run records a list of board cards reads, by the runs asked; under `board:`, so run and
   * attention events refetch the running step and rounds.
   */
  cardReads: (projectId: string, runs: readonly string[]): string =>
    `board:${projectId}:cards:${runs.join(',')}`,
  /** The forge's titles for some issues, which board cards print and the board filter searches. */
  forgeTitles: (projectId: string, issues: readonly number[]): string =>
    `forge-titles:${projectId}:${issues.join(',')}`,
  /** The forge's numbers for the pull requests some runs named. */
  forgeChanges: (projectId: string, changes: readonly { run: string; url: string }[]): string =>
    `forge-changes:${projectId}:${changes.map(c => `${c.run}@${encodeURIComponent(c.url)}`).join(',')}`,
  /** Every resource's limit, holders, waiting paused runs and queue (`GET /api/capacity/list`), install-wide. */
  capacity: 'capacity',
  packGraph: (projectId: string, pack: string): string =>
    `${PACKS}:graph:${projectId}:${encodeURIComponent(pack)}`,
  /** The prefix of every run list of a scope, to refetch them all; no read uses it as its key. */
  runs,
  /** One page of a runs tab. */
  runsTab: (scope: Scope, q: RunsTabQuery): string =>
    `${runs(scope)}:tab:${q.filter}:${String(q.offset)}:${String(q.finishedOffset)}:${String(q.refusedOffset)}:${String(q.watchingSince)}:${encodeURIComponent(q.search)}`,
  /** Where one start stands by its id, for the card that sent it; under `runs`, as the lists are. */
  start: (id: string): string => `runs:start:${id}`,
  /** The runs of a scope that have not ended, whatever a tab or a search shows. */
  activeRuns: (scope: Scope): string => `${runs(scope)}:active`,
  run: (id: string): string => `run:${id}`,
  /**
   * The runs answered in this tab that something else must continue (`lib/answered-runs.ts`).
   * No read loads it, so invalidating it would lose them.
   */
  answeredRuns: 'answered-runs' as const,
  /**
   * The graph of the workflow a run ran. Not under `run:`, which every live event refetches.
   * `sourceRoot` is where the run detail says its source is recorded, null while it names none:
   * some starts create the run shortly before they record it, and a graph read in between comes
   * from the live definition, so it must not stand once the record is there.
   */
  runGraph: (runId: string, sourceRoot: string | null): string =>
    `run-graph:${runId}:${sourceRoot ?? 'live'}`,
  metrics: (scope: Scope, since: string): string => `metrics:${scopeKey(scope)}:${since}`,
  metricViews: (scope: Scope): string => `metric-views:${scopeKey(scope)}`,
  projectForge: (projectId: string): string => `project-forge:${projectId}`,
  messages: (conversationId: string): string => `messages:${conversationId}`,
  conversations: (scope: Scope): string => `conversations:${scopeKey(scope)}`,
  envVars: (projectId: string): string => `envVars:${projectId}`,
  artifacts: (runId: string): string => `artifacts:${runId}`,
  // Installation-wide settings surfaces (static keys — one row each).
  config: 'config' as const,
  /** Who the console acts as and whether it may administer (`GET /api/operator/whoami`). */
  whoami: 'whoami' as const,
  // Health has two consumers — the Settings SystemPanel and the IDE docker-check.
  // Both must read via lib/health's useHealth() so they share this one cache entry
  // instead of issuing duplicate /api/health fetches.
  health: 'health' as const,
  providers: 'providers' as const,
  plugins: PLUGINS,
  /** The same list with what an update would install, which waits on GitHub; under `plugins`. */
  pluginUpdates: `${PLUGINS}:updates`,
  pluginMarketplace: PLUGIN_MARKETPLACE,
  /** One search of the marketplace; under `pluginMarketplace`, so a refresh reads it again. */
  pluginSearch: (search: string): string => `${PLUGIN_MARKETPLACE}:${encodeURIComponent(search)}`,
  observing: 'observing' as const,
  events: (projectId: string): string => `events:${projectId}`,
  updateCheck: 'update-check' as const,
  githubConnection: 'github-connection' as const,
  providerConnections: 'provider-connections' as const,
  /** The stored credentials and defaults; under `provider-connections` so one invalidation refreshes both. */
  storedCredentials: 'provider-connections:stored' as const,
  userAiPrefs: 'user-ai-prefs' as const,
  /**
   * A provider's model listing for a Settings scope; under `provider-connections`, so
   * connecting or removing a credential refetches the listings it can change.
   */
  providerModels: (id: string, scope: string): string =>
    `provider-connections:models:${id}:${scope}`,
} as const;
