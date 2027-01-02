/**
 * What `workflow status` needs: the project it resolves to, the active runs (`readRunList`, the
 * read behind `workflow runs`), and the two views of them. Text and JSON come from the same read.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { findCodebaseForCheckoutPath } from '@archon/core/services/codebase-checkout-resolver';
import { lostRunOf } from '@archon/core/services/run-attention-watch';
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import { readListedProjects } from '@archon/core/operations/listed-projects';
import { RUN_LIST_LIMIT } from '@archon/core/operations/operator-declarations/run-list';
import type { readHeldStarts } from '@archon/core/workflows/live-runs';
import { readRunList, type ListedRun } from '@archon/core/workflows/run-list-read';
import { withObservedOwners } from '@archon/workflows/attention-queue';
import { readCapacityWaitNow } from '@archon/workflows/capacity-wait';
import {
  ownerLostMovesText,
  ownerLostRun,
  waitsOnLostText,
} from '@archon/workflows/owner-lost-text';
import type { RunDocument } from '@archon/workflows/run-document';
import {
  attentionItemsOf,
  readRunItems,
  readRunNeeds,
  type RunNeeds,
} from '@archon/workflows/run-needs';
import { runNodes } from '@archon/workflows/run-nodes';
import { runWaits } from '@archon/workflows/run-waits';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { RunOwnerObservation } from '@archon/workflows/schemas/workflow-run-listing';
import type { latestWorkflowNotices } from '@archon/workflows/workflow-notice';
import type { CliReaders } from '../utils/command-host';
import { STATUS_PAGE } from '../utils/status-page';
import { writeJsonLine } from '../utils/stdout';
import { unreadableRunLines } from './run-list-text';
import { printStatusRun } from './workflow-inspect';
import { fetchVerboseEvents } from './workflow-node-summaries';
import { getLog, inheritedWorkflowCodebase } from './workflow-shared';

type HeldStarts = Awaited<ReturnType<typeof readHeldStarts>>;
type Notices = Awaited<ReturnType<typeof latestWorkflowNotices>>;

export async function resolveStatusCodebase(
  host: CliReaders,
  cwd: string,
  all: boolean | undefined
) {
  const inherited = await inheritedWorkflowCodebase(host, all);
  if (inherited !== undefined || all) return inherited;
  try {
    return await findCodebaseForCheckoutPath(cwd, host.records.codebases);
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, cwd }, 'cli.workflow_status_codebase_lookup_failed');
    throw new Error(`Failed to resolve workflow status project: ${err.message}`, { cause: err });
  }
}

/** The active runs `workflow status` lists, each with its row, and what the list says beside them. */
export type ActiveRuns = Awaited<ReturnType<typeof readRunList>>;

/**
 * The running and paused runs of `projectId`, or of the install: the first page. With `lost`, every
 * run of all pages whose owner reads `unreachable`; `unknown` is never lost.
 */
export async function readActiveRuns(
  host: CliReaders,
  projectId: string | undefined,
  lost: boolean
): Promise<ActiveRuns> {
  const found = await readListedProjects(host.records.codebases, projectId);
  if (!found.ok) throw new Error(found.refusal.message);
  const limit = lost ? RUN_LIST_LIMIT.max : STATUS_PAGE;
  const readPage = (after?: string): Promise<ActiveRuns> =>
    readRunList(host.deps.store, found.projects, {
      statuses: ['running', 'paused'],
      after,
      limit,
    });
  const first = await readPage();
  if (!lost) return first;
  const entries: ActiveRuns['entries'] = [];
  const degraded: ActiveRuns['list']['degraded'] = [];
  for (let page = first; ; page = await readPage(page.list.next)) {
    entries.push(...page.entries.filter(({ summary }) => summary.owner === 'unreachable'));
    degraded.push(...page.list.degraded);
    if (page.list.next === null) break;
  }
  const runs = entries.map(({ summary }) => summary);
  return { list: { ...first.list, runs, total: runs.length, next: null, degraded }, entries };
}

/** Attention's read, over the owners the list observed, so that no owner is observed twice. */
function attentionSource(host: CliReaders, { entries }: ActiveRuns) {
  return withObservedOwners(
    attentionQueueSource(host.deps.store, host.records.isolation),
    new Map(entries.map(({ summary }) => [summary.id, summary.owner]))
  );
}

/**
 * What a listed run's Owner line says; none when its state needs no owner. Only a run reported
 * unreachable has moves to name, its own or those of the lost sub-run it waits on. When that read
 * fails none is named: a guess could offer the wrong command, and the listing goes on without it.
 */
async function ownerText(
  host: CliReaders,
  run: WorkflowRun,
  owner: RunOwnerObservation | null,
  needs: RunNeeds
): Promise<string | undefined> {
  if (owner !== 'unreachable') return owner ?? undefined;
  try {
    const isOwn = needs.items.some(item => item.kind === 'owner_lost');
    const lost = ownerLostRun(isOwn ? run : await lostRunOf(host.deps.store, run));
    const waits = lost.id === run.id ? '' : `${waitsOnLostText(lost)}; `;
    return `${owner} — ${waits}${ownerLostMovesText(lost)}`;
  } catch (error) {
    getLog().warn({ err: error, runId: run.id }, 'cli.workflow_status_lost_run_unreadable');
    tellOperator(`Could not read which run ${run.id} waits on: ${(error as Error).message}`);
    return owner;
  }
}

/** The fields `workflow status` adds to a run that can be left unread; the first two are `workflow get`'s. */
type UnreadField =
  Extract<RunDocument['unread'][number], 'attentionItems' | 'waits.capacity'> | 'nodes';

/** A listed run as JSON: its summary, what it needs and waits for, and its latest notice. */
async function statusRunJson(
  host: CliReaders,
  source: ReturnType<typeof attentionSource>,
  { summary, row }: ListedRun,
  notices: Notices,
  verbose: boolean
) {
  const attentionItems = attentionItemsOf(await readRunItems(source, row));
  const capacity = await readCapacityWaitNow(host.deps.store, row);
  const events = verbose ? await fetchVerboseEvents(host, row.id) : undefined;
  const unread: UnreadField[] = [
    ...(attentionItems === undefined ? (['attentionItems'] as const) : []),
    ...(capacity === undefined ? (['waits.capacity'] as const) : []),
    ...(verbose && events === undefined ? (['nodes'] as const) : []),
  ];
  return {
    ...summary,
    notice: notices.get(row.id) ?? null,
    attentionItems: attentionItems ?? null,
    waits: runWaits(row, capacity ?? null),
    ...(verbose
      ? { nodes: events === undefined ? null : runNodes(row, events, { verbose: true }) }
      : {}),
    unread,
  };
}

/**
 * The JSON view: the document `workflow runs --json` prints, for the active runs, with what the
 * command adds to it and to each run. It walks no run's sub-runs, which are runs of the list.
 */
export async function writeStatusJson(
  host: CliReaders,
  active: ActiveRuns,
  notices: Notices,
  { holds, heldStarts }: Pick<HeldStarts, 'holds' | 'heldStarts'>,
  opts: { verbose?: boolean; lost?: boolean }
): Promise<void> {
  const source = attentionSource(host, active);
  const runs: Awaited<ReturnType<typeof statusRunJson>>[] = [];
  for (const entry of active.entries)
    runs.push(await statusRunJson(host, source, entry, notices, opts.verbose === true));
  await writeJsonLine({
    ok: true,
    ...active.list,
    runs,
    ownerFilter: opts.lost ? 'unreachable' : null,
    holds,
    heldStarts,
  });
}

/** The text view: each run with its notice and owner, headed by what the listing was asked for. */
export async function printStatusText(
  host: CliReaders,
  active: ActiveRuns,
  notices: Notices,
  opts: { verbose?: boolean; lost?: boolean }
): Promise<void> {
  const { entries } = active;
  const unreadable = unreadableRunLines(active.list.degraded);
  if (opts.lost) {
    console.log('Showing only runs whose recorded owner on this host does not answer (--lost).');
  }
  if (entries.length > 0) {
    console.log(`\nActive workflows (${entries.length}):\n`);
    const source = attentionSource(host, active);
    for (const { summary, row } of entries) {
      const needs = await readRunNeeds(source, row);
      const owner = await ownerText(host, row, summary.owner, needs);
      await printStatusRun(host, row, opts.verbose, notices.get(row.id), owner, needs);
    }
  } else if (unreadable.length === 0) {
    console.log(opts.lost ? 'No active run has an unreachable owner.' : 'No active workflows.');
  }
  for (const line of unreadable) console.log(line);
}
