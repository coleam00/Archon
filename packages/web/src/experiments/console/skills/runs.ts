import type { paths } from '@/lib/api.generated';
import type { ListRunsOptions, RunsAttention } from '../primitives/run';
export type { ListRunsOptions, RunsAttention } from '../primitives/run';
import { requestJson, buildApiUrl, failedResponse } from '../lib/http';
import { isItemAsk, toAttentionEntries, toStuckRuns, toRun, type Run } from '../primitives/run';
import { toRunEvent, type RunEvent, type RunNodeState } from '../primitives/event';
import type { KnownPath } from '../lib/run-paths';
import type { components } from '@/lib/api.generated';

type DashboardRunsResponse = components['schemas']['DashboardRunsResponse'];
export type RunCounts = DashboardRunsResponse['counts'];
export type EndTurnStalls =
  paths['/api/workflows/runs/{runId}/end-turn']['post']['requestBody']['content']['application/json']['stalls'];

function normalizeCounts(c: Partial<RunCounts>): RunCounts {
  return {
    all: c.all ?? 0,
    running: c.running ?? 0,
    paused: c.paused ?? 0,
    failed: c.failed ?? 0,
    completed: c.completed ?? 0,
    cancelled: c.cancelled ?? 0,
    pending: c.pending ?? 0,
  };
}

export async function listRuns(
  opts: ListRunsOptions = {}
): Promise<{ runs: Run[]; counts: RunCounts; total: number }> {
  const res = await requestJson('/api/dashboard/runs', 'get', {
    query: {
      codebaseId: opts.codebaseId,
      status: opts.status,
      limit: opts.limit?.toString(),
      offset: opts.offset?.toString(),
    },
  });
  return {
    runs: res.runs.map(toRun),
    counts: normalizeCounts(res.counts),
    total: res.total,
  };
}

/**
 * The attention list: the whole install's, or, given a project (its registered id), what
 * `archon workflow attention --project` lists for it, selected by the server's queue rule.
 */
export async function listRunsNeedingAttention(project?: string): Promise<RunsAttention> {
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
    // A run nothing can read or continue has a row too, and is drawn from its entry instead.
    runs: res.runs
      .filter(raw => !isStuck.has(raw.id))
      .map(raw => {
        const run = toRun(raw);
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

export async function listGlobalCounts(): Promise<RunCounts> {
  // Counts without any codebase filter — used by top chrome pill.
  const res = await requestJson('/api/dashboard/runs', 'get', { query: { limit: '1' } });
  return normalizeCounts(res.counts);
}

export async function getRun(
  id: string
): Promise<{ run: Run; events: RunEvent[]; nodes: RunNodeState[]; knownPaths: KnownPath[] }> {
  const res = await requestJson('/api/workflows/runs/{runId}', 'get', { params: { runId: id } });
  return {
    run: toRun(res.run),
    events: res.events.map(toRunEvent),
    nodes: res.run.nodes,
    knownPaths: res.run.known_paths,
  };
}

export async function cancelRun(id: string): Promise<void> {
  await requestJson('/api/workflows/runs/{runId}/cancel', 'post', { params: { runId: id } });
}

/** Records a request to end stalled tool turns; resolves to the server's account of it. */
export async function endTurnRequest(id: string, stalls: EndTurnStalls): Promise<string> {
  const res = await requestJson('/api/workflows/runs/{runId}/end-turn', 'post', {
    params: { runId: id },
    body: { stalls },
  });
  return res.message;
}

type RespondWorkflowRunBody = components['schemas']['RespondWorkflowRunBody'];

export async function respondRun(
  id: string,
  decision: string,
  text?: string,
  expectedGate?: RespondWorkflowRunBody['expectedGate']
): Promise<void> {
  const body: RespondWorkflowRunBody = { decision, text, expectedGate };
  await requestJson('/api/workflows/runs/{runId}/respond', 'post', { params: { runId: id }, body });
}

type AnswerWorkflowRunBody = components['schemas']['AnswerWorkflowRunBody'];

/**
 * Answer a paused attention wait in its declared form. `occurrence` is the one the run's
 * attention reports; the server refuses an answer meant for any other pause.
 */
export async function answerRun(
  id: string,
  occurrence: string,
  choose: string[],
  text?: string
): Promise<void> {
  const body: AnswerWorkflowRunBody = { occurrence, choose, text };
  await requestJson('/api/workflows/runs/{runId}/answer', 'post', { params: { runId: id }, body });
}

/**
 * Answer an attention item by its ref, through the answer operation the CLI's
 * `workflow answer --ref` uses. An ask a completed run left is answered only this way.
 */
export async function answerAttentionItem(
  ref: string,
  choose: string[],
  text?: string
): Promise<void> {
  await requestJson('/api/attention/answer', 'post', { body: { ref, choose, text } });
}

/** Asks the server to resume a run; resolves to the server's account of what it started. */
export async function resumeRun(id: string): Promise<string> {
  const res = await requestJson('/api/workflows/runs/{runId}/resume', 'post', {
    params: { runId: id },
  });
  return res.message;
}

export async function abandonRun(id: string): Promise<void> {
  await requestJson('/api/workflows/runs/{runId}/abandon', 'post', { params: { runId: id } });
}

/**
 * Re-exported from the generated OpenAPI types so the console doesn't drift
 * from the server contract. Schema lives in
 * packages/server/src/routes/schemas/workflow.schemas.ts.
 */
export type ArtifactFile = components['schemas']['ArtifactFile'];

export async function listRunArtifacts(runId: string): Promise<ArtifactFile[]> {
  const res = await requestJson('/api/runs/{runId}/artifacts', 'get', { params: { runId } });
  return res.files;
}

/** Fetch a single artifact file as text (markdown or plain). */
export async function fetchArtifact(runId: string, path: string): Promise<string> {
  const url = buildApiUrl('/api/artifacts/{runId}/{filename}', 'get', {
    params: { runId, filename: path },
  });
  const res = await fetch(url);
  if (!res.ok) throw await failedResponse(res, url);
  return res.text();
}
