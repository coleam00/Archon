import type { paths } from '@/lib/api.generated';
import type {
  ListRunsOptions,
  RunList,
  RunsAttention,
  RunsTab,
  RunsTabQuery,
} from '../primitives/run';
export type { ListRunsOptions, RunsAttention } from '../primitives/run';
import { NO_STARTS, type ListedStarts } from '../primitives/start';
import { requestJson, buildApiUrl, failedResponse } from '../lib/http';
import {
  ACTIVE_STATUSES,
  isItemAsk,
  storedStatuses,
  toAttentionEntries,
  toAttentionRun,
  toDetailRun,
  toListedRun,
  toStuckRuns,
  type Run,
} from '../primitives/run';
import { toRunEvent, type LoopRound, type RunEvent, type RunNodeState } from '../primitives/event';
import type { WorkflowGraphNode } from '../primitives/workflow-graph';
import type { KnownPath } from '../lib/run-paths';
import type { ArtifactContent } from '../primitives/artifact';
import type { components } from '@/lib/api.generated';

type DashboardRunsResponse = components['schemas']['DashboardRunsResponse'];
export type RunCounts = DashboardRunsResponse['counts'];
export type EndTurnStalls = NonNullable<
  paths['/api/run/end-turn']['post']['requestBody']['content']['application/json']['stalls']
>;

export async function listRuns(opts: ListRunsOptions = {}): Promise<RunList> {
  const askedAt = performance.now();
  const res = await requestJson('/api/dashboard/runs', 'get', {
    query: {
      codebaseId: opts.codebaseId,
      status: opts.status?.flatMap(storedStatuses).join(','),
      search: opts.search,
      endedAfter:
        opts.endedAfter === undefined ? undefined : new Date(opts.endedAfter).toISOString(),
      limit: opts.limit,
      offset: opts.offset,
    },
  });
  return {
    askedAt,
    runs: res.runs.map(toListedRun),
    counts: res.counts,
    total: res.total,
  };
}

/** How many runs a page of a runs tab holds. */
export const RUNS_PAGE = 50;

/**
 * The starts with no run that a runs tab shows. The waiting ones go above the active runs on the
 * first page of Running and All. The refused ones are open until someone retries or withdraws
 * them, so Failed and All page through them; Running shows those refused since the page opened.
 */
async function listTabStarts(
  codebaseId: string | undefined,
  { filter, search, offset, refusedOffset, watchingSince }: RunsTabQuery
): Promise<ListedStarts> {
  if (filter !== 'running' && filter !== 'failed' && filter !== 'all') return NO_STARTS;
  const starts = await requestJson('/api/dashboard/starts', 'get', {
    query: {
      codebaseId,
      search: search === '' ? undefined : search,
      refusedAfter: filter === 'running' ? new Date(watchingSince).toISOString() : undefined,
      limit: RUNS_PAGE,
      offset: refusedOffset,
    },
  });
  return filter === 'failed' || offset > 0 ? { ...starts, waiting: [] } : starts;
}

/**
 * One page of a runs tab. The Running tab also reads the runs that finished since the page
 * opened, because a short run can finish before the first read: without them, starting one
 * leaves the tab empty and the only sign of it is a counter on another tab.
 *
 * The starts are read before the runs: a start moves forward into its run, so one that does so
 * between the two reads is in both, where the run is shown, and never in neither.
 */
export async function listRunsTab(
  codebaseId: string | undefined,
  query: RunsTabQuery
): Promise<RunsTab> {
  const { filter, search, offset, finishedOffset, watchingSince } = query;
  const listed = await listTabStarts(codebaseId, query);
  const matching = { codebaseId, search: search === '' ? undefined : search, limit: RUNS_PAGE };
  const [tab, finished] = await Promise.all([
    listRuns({ ...matching, status: filter === 'all' ? undefined : [filter], offset }),
    filter === 'running'
      ? listRuns({ ...matching, endedAfter: watchingSince, offset: finishedOffset })
      : null,
  ]);
  const isRun = new Set([...tab.runs, ...(finished?.runs ?? [])].map(run => run.id));
  const starts = {
    ...listed,
    waiting: listed.waiting.filter(({ id }) => id === null || !isRun.has(id)),
  };
  if (finished === null) return { ...tab, finished, starts };
  // A run that ended between the two reads is in both.
  const ended = new Set(finished.runs.map(run => run.id));
  return { ...tab, runs: tab.runs.filter(run => !ended.has(run.id)), finished, starts };
}

/** Every run of a project, or of the install, that has not ended. */
export async function listActiveRuns(
  codebaseId?: string
): Promise<Pick<RunList, 'askedAt' | 'runs'>> {
  const askedAt = performance.now();
  const runs = new Map<string, Run>();
  let offset = 0;
  let page: RunList;
  do {
    page = await listRuns({ codebaseId, status: ACTIVE_STATUSES, offset });
    for (const run of page.runs) runs.set(run.id, run);
    offset += page.runs.length;
  } while (page.runs.length > 0 && offset < page.total);
  return { askedAt, runs: [...runs.values()] };
}

/**
 * The attention list: the whole install's, or, given a project (its registered id), what
 * `archon workflow attention --project` lists for it, selected by the server's queue rule.
 */
export async function listRunsNeedingAttention(project?: string): Promise<RunsAttention> {
  const askedAt = performance.now();
  const res = await requestJson('/api/runs/attention', 'get', { query: { project } });
  if (!('runs' in res)) throw new Error('Attention endpoint returned counts instead of runs');
  // A sub-run's row names no item; the queue gives it its root run's.
  const itemKeys = new Map(
    res.items.flatMap(item =>
      'run' in item && item.run !== undefined ? [[item.run.id, item.item?.key ?? null]] : []
    )
  );
  const stuck = toStuckRuns(res.items);
  const isStuck = new Set(stuck.map(run => run.runId));
  return {
    askedAt,
    // A run nothing can read or continue has a row too, and is drawn from its entry instead.
    runs: res.runs
      .filter(raw => !isStuck.has(raw.id))
      .map(raw => {
        const run = toAttentionRun(raw);
        return { ...run, itemKey: itemKeys.get(run.id) ?? run.itemKey };
      }),
    stuck,
    asks: res.items.filter(isItemAsk),
    entries: toAttentionEntries(res.items, res.lines),
    answerRefusals: res.answerRefusals,
    itemIds: new Set(res.items.flatMap(item => (item.item === undefined ? [] : [item.item.id]))),
    refs: new Set(res.items.map(item => item.ref)),
    degraded: res.degraded ?? [],
  };
}

/** A run that another run started. */
export type SubRun = components['schemas']['SubRun'];

export async function getRun(id: string): Promise<{
  run: Run;
  events: RunEvent[];
  nodes: RunNodeState[];
  loopRounds: LoopRound[];
  knownPaths: KnownPath[];
  /** Every run this one started directly; null when the server could not read them. */
  subRuns: SubRun[] | null;
}> {
  const res = await requestJson('/api/workflows/runs/{runId}', 'get', { params: { runId: id } });
  return {
    run: toDetailRun(res.run),
    events: res.events.map(toRunEvent),
    nodes: res.run.nodes,
    loopRounds: res.run.loop_rounds ?? [],
    knownPaths: res.run.known_paths,
    subRuns: res.run.sub_runs,
  };
}

/** The nodes of the workflow the run ran, those inside its loops too, from the source it recorded. */
export async function getRunGraph(runId: string): Promise<WorkflowGraphNode[]> {
  const { nodes } = await requestJson('/api/workflows/runs/{runId}/graph', 'get', {
    params: { runId },
  });
  return nodes;
}

/** The fields in which a cancel or an abandon answers what it left behind. */
type LeftBehind = Pick<
  components['schemas']['RunAbandonResult']['runs'][0],
  'cleanupWarnings' | 'cascadeFailures' | 'blockedParentRunId'
>;

/**
 * What ending a run left behind, one sentence each: sub-runs it could not stop, a parent that
 * stays paused, and what its cleanup kept, a run hold among them.
 */
function leftBehind({
  cascadeFailures = 0,
  blockedParentRunId,
  cleanupWarnings,
}: LeftBehind): string[] {
  return [
    ...(cascadeFailures > 0
      ? [`${String(cascadeFailures)} sub-run(s) could not be stopped and may still be running.`]
      : []),
    ...(blockedParentRunId === undefined
      ? []
      : [
          `Parent run ${blockedParentRunId} was blocked on this sub-run and stays paused. Resume it so it reads this sub-run's outcome, or abandon it too.`,
        ]),
    ...cleanupWarnings,
  ];
}

/**
 * Cancels the run; resolves to what the console tells the operator: that it is still stopping,
 * and what the cancel left behind. Null when it ended with nothing to say.
 */
export async function cancelRun(id: string): Promise<string | null> {
  const { runs } = await requestJson('/api/run/cancel', 'post', { body: { run: id } });
  const said = runs.flatMap(run => [
    ...(run.stop === 'stopping'
      ? ['Cancel requested; the run reads cancelled once its executor has stopped it.']
      : []),
    ...leftBehind(run),
  ]);
  return said.length === 0 ? null : said.join(' ');
}

/** Requests a pause before the run's next node, loop round or list item; says whether one was already requested. */
export async function pauseRun(id: string): Promise<{ alreadyRequested: boolean }> {
  const res = await requestJson('/api/run/pause', 'post', { body: { run: id } });
  return res.runs[0];
}

/**
 * Records a request to end the stalled turns `stalls` names, through the end-turn operation the
 * CLI's `workflow end-turn` uses; resolves to what the console tells the operator.
 */
export async function endTurnRequest(id: string, stalls: EndTurnStalls): Promise<string> {
  const res = await requestJson('/api/run/end-turn', 'post', { body: { run: id, stalls } });
  return res.runs
    .map(
      run =>
        `Recorded an end-turn request for ${run.nodes.join(', ')}. A live owner ends the observed stall if it is still active.`
    )
    .join('\n');
}

/**
 * Answer an attention item by its ref, through the answer operation the CLI's
 * `workflow answer --ref` uses: a gate, an attention wait, or an ask a completed run left.
 * For a run, the reply says who continues it.
 */
export async function answerAttentionItem(
  ref: string,
  choose: string[],
  text?: string
): Promise<components['schemas']['AttentionAnswerResult']> {
  return requestJson('/api/attention/answer', 'post', { body: { ref, choose, text } });
}

/** Asks the server to resume a run; resolves once it continues, to what the console tells the operator. */
export async function resumeRun(id: string): Promise<string> {
  const res = await requestJson('/api/run/resume', 'post', { body: { run: id } });
  return res.runs.map(run => `Resuming workflow: ${run.workflowName}`).join('\n');
}

/** Where a restart's start stands, and the id of the run that replaces the stopped one. */
export type Restarted = Pick<
  components['schemas']['RunRestartResult']['runs'][0],
  'status' | 'newRunId'
>;

/**
 * Asks the server to start a stopped run again from its record (`runRestart`); resolves to where
 * its start stands: `admitted` as the run `newRunId`, `queued` with the id its run will have, or
 * `pending` with none until its host prepares it.
 */
export async function restartRun(id: string): Promise<Restarted> {
  const res = await requestJson('/api/run/restart', 'post', { body: { run: id } });
  const { status, newRunId } = res.runs[0] ?? { status: 'pending', newRunId: null };
  return { status, newRunId };
}

/** Abandons the run; resolves to what the abandon left behind, null when nothing. */
export async function abandonRun(id: string): Promise<string | null> {
  const { runs } = await requestJson('/api/run/abandon', 'post', { body: { run: id } });
  const left = runs.flatMap(leftBehind);
  return left.length === 0 ? null : left.join(' ');
}

/**
 * Re-exported from the generated OpenAPI types so the console doesn't drift
 * from the server contract. Schema lives in
 * packages/server/src/routes/schemas/workflow.schemas.ts.
 */
export type ArtifactFile = components['schemas']['ArtifactFile'];

/** A run's artifact files, and the paths the server could not read. */
export type RunArtifacts = components['schemas']['ListArtifactsResponse'];

export function listRunArtifacts(runId: string): Promise<RunArtifacts> {
  return requestJson('/api/runs/{runId}/artifacts', 'get', { params: { runId } });
}

/** Reads one artifact file. The server says which are not text; their bytes are not read here. */
export async function fetchArtifact(runId: string, path: string): Promise<ArtifactContent> {
  const url = buildApiUrl('/api/artifacts/{runId}/{filename}', 'get', {
    params: { runId, filename: path },
  });
  const res = await fetch(url);
  if (!res.ok) throw await failedResponse(res, url);
  if (res.headers.get('content-type') === 'application/octet-stream') {
    await res.body?.cancel();
    return { kind: 'binary' };
  }
  return { kind: 'text', text: await res.text() };
}
