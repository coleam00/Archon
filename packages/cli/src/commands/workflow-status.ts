/**
 * What `workflow status` needs beside the listing: the project it resolves to, and what this
 * process sees of each active run's owner.
 */
import { findCodebaseForCheckoutPath } from '@archon/core/services/codebase-checkout-resolver';
import { observeRunOwner } from '@archon/core/services/run-attention-watch';
import { eventWaitRef } from '@archon/workflows/attention-queue';
import type { CliReaders } from '../utils/command-host';
import {
  elsewhereFacts,
  observeRunOwners,
  unfinishedSubRuns,
  waitedOnElsewhere,
  type ElsewhereFacts,
  type UnfinishedSubRun,
} from '@archon/workflows/owner-observation';
import { needsOwnProcess } from '@archon/workflows/run-attention-resolution';
import { readChildBlock } from '@archon/workflows/schemas/child-block';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type {
  DashboardWorkflowRun,
  RunOwnerObservation,
} from '@archon/workflows/schemas/workflow-run-listing';
import { runAttention } from '@archon/workflows/schemas/workflow-run';
import { writeJsonLine } from '../utils/stdout';
import { buildNodeSummaries, fetchVerboseEvents } from './workflow-node-summaries';
import { printStatusRun } from './workflow-inspect';
import type { readHeldStarts } from '@archon/core/workflows/live-runs';
import { getLog, inheritedWorkflowCodebase } from './workflow-shared';

import { latestWorkflowNotices } from '@archon/workflows/workflow-notice';

type HeldStarts = Awaited<ReturnType<typeof readHeldStarts>>;

export async function resolveStatusCodebase(
  host: CliReaders,
  cwd: string,
  all: boolean | undefined
) {
  try {
    const codebase = await inheritedWorkflowCodebase(host, all);
    if (codebase === undefined && !all) {
      return await findCodebaseForCheckoutPath(cwd, host.records.codebases);
    }
    return codebase;
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, cwd }, 'cli.workflow_status_codebase_lookup_failed');
    throw new Error(`Failed to resolve workflow status project: ${err.message}`, { cause: err });
  }
}

/**
 * What this process sees of each run's owner, by the rule `workflow wait` and `workflow resume`
 * use, in `runs`' order. Reading changes nothing: a run whose owner does not answer is listed, never
 * ended. An observation that itself failed reads `unknown`: a read that cannot be made must
 * never read as gone, and must not fail the listing.
 */
export async function statusOwners(
  host: CliReaders,
  runs: readonly DashboardWorkflowRun[]
): Promise<Map<string, RunOwnerObservation | null>> {
  const observe = async (run: WorkflowRun): Promise<RunOwnerObservation | null> => {
    try {
      return await observeRunOwner(host.deps.store, run);
    } catch (error) {
      getLog().warn({ err: error, runId: run.id }, 'cli.workflow_status_owner_unreadable');
      return 'unknown';
    }
  };
  const observed = await observeRunOwners({ runs: async () => [...runs], observe }, runs);
  return new Map(runs.map((run, index) => [run.id, observed[index] ?? null]));
}

/** `--lost` keeps only runs reported unreachable; `unknown` is never lost. */
export function lostOnly(
  runs: DashboardWorkflowRun[],
  owners: ReadonlyMap<string, RunOwnerObservation | null>
): DashboardWorkflowRun[] {
  return runs.filter(run => owners.get(run.id) === 'unreachable');
}

async function verboseStatusRuns(
  host: CliReaders,
  runs: DashboardWorkflowRun[],
  rawEvents = false
) {
  const fetchedPerRun = await Promise.all(
    runs.map(run => fetchVerboseEvents(host, run.id, rawEvents))
  );
  if (fetchedPerRun.some(result => result.failed)) {
    throw new Error('Failed to fetch workflow events for verbose status.');
  }
  return runs.map((run, i) => {
    const runEvents = fetchedPerRun[i]?.events ?? [];
    return rawEvents
      ? { ...run, ...waitFields(run), events: runEvents }
      : { ...run, ...waitFields(run), nodes: buildNodeSummaries(runEvents) };
  });
}

/** What a run waits for: its attention, and the ref of the event wait it is paused at. */
function waitFields(run: DashboardWorkflowRun) {
  return { attention: runAttention(run), event_wait_ref: eventWaitRef(run) ?? null };
}

/** The JSON view: each run with its notice and owner, and what the listing was asked for. */
export async function writeStatusJson(
  host: CliReaders,
  runs: DashboardWorkflowRun[],
  owners: ReadonlyMap<string, RunOwnerObservation | null>,
  notices: Awaited<ReturnType<typeof latestWorkflowNotices>>,
  scopeFallback: boolean,
  holds: HeldStarts['holds'],
  heldStarts: HeldStarts['heldStarts'],
  opts: { verbose?: boolean; rawEvents?: boolean; lost?: boolean }
): Promise<void> {
  const common = {
    ownerFilter: opts.lost ? 'unreachable' : null,
    scopeFallback,
    holds,
    heldStarts,
  };
  if (!opts.verbose) {
    await writeJsonLine({
      runs: runs.map(run => ({
        ...run,
        ...waitFields(run),
        notice: notices.get(run.id) ?? null,
        owner: owners.get(run.id) ?? null,
      })),
      ...common,
    });
    return;
  }
  const runsOutput = await verboseStatusRuns(host, runs, opts.rawEvents);
  await writeJsonLine({
    runs: runsOutput.map(run => ({
      ...run,
      notice: notices.get(run.id) ?? null,
      owner: owners.get(run.id) ?? null,
    })),
    ...common,
  });
}

async function readStatusRunInspect(
  host: CliReaders,
  run: DashboardWorkflowRun,
  owner: RunOwnerObservation | null | undefined,
  now: number
): Promise<{
  elsewhere: ElsewhereFacts | null;
  subRuns: readonly UnfinishedSubRun[];
  blockedParentOwnerLost: boolean;
}> {
  let elsewhere: ElsewhereFacts | null = null;
  try {
    const found = await waitedOnElsewhere(host.deps.store, run, now);
    if (found !== null) elsewhere = elsewhereFacts(run, found);
  } catch (error) {
    getLog().warn({ err: error, runId: run.id }, 'cli.workflow_status_elsewhere_unreadable');
  }
  if (readChildBlock(run) === undefined) {
    return { elsewhere, subRuns: [], blockedParentOwnerLost: false };
  }
  let subRuns: readonly UnfinishedSubRun[] = [];
  let blockedParentOwnerLost = false;
  try {
    subRuns = await unfinishedSubRuns(host.deps.store, run, now);
    blockedParentOwnerLost =
      subRuns.length === 0 &&
      owner === 'unreachable' &&
      (await needsOwnProcess(host.deps.store, run));
  } catch (error) {
    getLog().warn({ err: error, runId: run.id }, 'cli.workflow_status_subruns_unreadable');
  }
  return { elsewhere, subRuns, blockedParentOwnerLost };
}

/** The text view: each run with its notice and owner, headed by what the listing was asked for. */
export async function printStatusText(
  host: CliReaders,
  runs: DashboardWorkflowRun[],
  owners: ReadonlyMap<string, RunOwnerObservation | null>,
  notices: Awaited<ReturnType<typeof latestWorkflowNotices>>,
  opts: { verbose?: boolean; lost?: boolean }
): Promise<void> {
  if (opts.lost) {
    console.log('Showing only runs whose recorded owner on this host does not answer (--lost).');
  }
  if (runs.length === 0) {
    console.log(opts.lost ? 'No active run has an unreachable owner.' : 'No active workflows.');
    return;
  }

  console.log(`\nActive workflows (${runs.length}):\n`);
  const now = Date.now();
  for (const run of runs) {
    const owner = owners.get(run.id);
    const inspect = await readStatusRunInspect(host, run, owner, now);
    await printStatusRun(host, run, opts.verbose, notices.get(run.id), owner, inspect);
  }
}
