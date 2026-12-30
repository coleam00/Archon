import type { CliReaders } from '../utils/command-host';
import { observeRunOwner } from '@archon/core/services/run-attention-watch';
import { eventWaitRef } from '@archon/workflows/attention-queue';
import {
  elsewhereFacts,
  unfinishedSubRuns,
  waitedOnElsewhere,
} from '@archon/workflows/owner-observation';
import { needsOwnProcess } from '@archon/workflows/run-attention-resolution';
import { readChildBlock } from '@archon/workflows/schemas/child-block';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import {
  buildLoopRounds,
  getTerminalRecord,
  terminalReason,
} from '@archon/workflows/terminal-record';
import { runThroughput, type RunThroughput } from '@archon/workflows/throughput';
import { readRunUsageReport } from '@archon/workflows/run-usage-read';
import { readRunLimit } from '@archon/workflows/node-record-reader';
import type { RunUsageReport } from '@archon/workflows/schemas/run-usage-report';
import { readWorkflowNotices } from '@archon/workflows/workflow-notice';
import { buildNodeSummaries, listRunEvents } from './workflow-node-summaries';
import { writeJsonLine } from '../utils/stdout';
import { requestedBy, type RequestedBy } from '../utils/requested-by';
import { getLog, resolveRunTranscriptPath } from './workflow-shared';
import {
  type MissingTarget,
  missingRunLines,
  missingStartFields,
  readRunTarget,
  type RunTarget,
} from './run-target';
import { describeWaitingStart } from './queued-start-text';
import { capacityWaitJson } from './capacity-wait-text';
import { readCapacityWaitNow } from '@archon/workflows/capacity-wait';
import {
  buildLeaveBehind,
  type LeaveBehind,
  printRunDetail,
  readParseWarningEvents,
} from './workflow-inspect';
import type { PlainExit } from '../utils/exit-codes';

type WaitingStart = { kind: 'waiting' } & Awaited<ReturnType<typeof describeWaitingStart>>;

/** Print an id that names no run; exits 0 for a start that waits, which exists. */
async function printRunless(
  target: WaitingStart | MissingTarget,
  runId: string,
  json: boolean | undefined
): Promise<PlainExit> {
  if (target.kind === 'waiting') {
    if (json) await writeJsonLine(target.json);
    else console.log(target.lines.join('\n'));
    return 0;
  }
  // Not-found exits non-zero so `get <id> && ...` and CI checks see the
  // failure (the JSON envelope already carries ok:false for parsers).
  if (json)
    await writeJsonLine({ ok: false, runId, error: 'not_found', ...missingStartFields(target) });
  else console.log(missingRunLines(runId, target).join('\n'));
  return 1;
}

/**
 * Show detail for a single workflow run by ID (any status), or for a start with that id that
 * still waits (`queued-start-text`).
 *
 * Unlike `status` (active runs only), this resolves one run regardless of
 * status — so an agent can answer "did the review pass?" for a completed/failed
 * run. `--verbose` adds the per-node summary and each loop round; `--json` emits the
 * raw run plus its `notices` when it has any, and `nodes` and, for a run that looped,
 * `loop_rounds` when verbose (`--events` selects raw event rows instead).
 *
 * `runId` may be the short id printed by `workflow runs` (see readRunTarget).
 */
export async function workflowGetCommand(
  host: CliReaders,
  runId: string,
  json?: boolean,
  verbose?: boolean,
  cwd?: string,
  rawEvents?: boolean,
  throughput?: boolean
): Promise<PlainExit> {
  let target: Extract<RunTarget, { kind: 'run' | 'missing' }> | WaitingStart;
  try {
    const read = await readRunTarget(host, runId, cwd);
    target =
      read.kind === 'run' || read.kind === 'missing'
        ? read
        : { kind: 'waiting', ...(await describeWaitingStart(host.deps.store, read)) };
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, runId }, 'cli.workflow_get_failed');
    // In --json mode never throw — emit one parseable {ok:false} line (same
    // contract as the write commands) so a parsing agent always gets JSON.
    if (json) {
      await writeJsonLine({ ok: false, runId, error: err.message });
      return 1;
    }
    throw new Error(`Failed to get workflow run: ${err.message}`);
  }

  if (target.kind !== 'run') return printRunless(target, runId, json);
  const { run } = target;

  const history = await readGetHistory(host, run, json, rawEvents, throughput);
  if (!history) return 1;
  const { events, terminalRecord, throughputReport } = history;
  const usage = await readRunUsageReport(host.deps.store, run);
  const capacityWait = await readCapacityWaitNow(host.deps.store, run);

  // Leave-behind view (#2747): what did this run leave, and where. Assembled
  // from existing data — status/outcome, adoption chain, and its artifact file
  // list resolved through the persisted output_root (read-only by contract).
  let leaveBehind: LeaveBehind | undefined;
  try {
    leaveBehind = await buildLeaveBehind(host, run);
  } catch (error) {
    getLog().warn({ err: error as Error, runId: run.id }, 'cli.workflow_get_leave_behind_failed');
  }

  let transcriptPath: string | null = null;
  try {
    transcriptPath = await resolveRunTranscriptPath(host, run);
  } catch (error) {
    getLog().warn({ err: error as Error, runId: run.id }, 'cli.workflow_get_transcript_failed');
  }

  const origin = await requestedBy(host, run.metadata);
  if (json) {
    return writeWorkflowGetJson(
      {
        ...run,
        requested_by: origin,
        usage,
        event_wait_ref: eventWaitRef(run) ?? null,
        capacity_wait: capacityWait && capacityWaitJson(capacityWait),
      },
      transcriptPath,
      terminalRecord,
      leaveBehind,
      events,
      verbose,
      rawEvents,
      throughputReport
    );
  }

  const limit = await readRunLimit(host.deps.store, run);
  const quietElsewhere = await waitedOnElsewhere(host.deps.store, run, Date.now());
  const elsewhere = quietElsewhere === null ? null : elsewhereFacts(run, quietElsewhere);
  // Read from the children, not from the wait, so a sub-run's own sub-runs are named too.
  const isBlockedOnChildren = readChildBlock(run) !== undefined;
  const subRuns = isBlockedOnChildren ? await unfinishedSubRuns(host.deps.store, run) : [];
  const blockedParentOwnerLost =
    isBlockedOnChildren &&
    subRuns.length === 0 &&
    (await needsOwnProcess(host.deps.store, run)) &&
    (await observeRunOwner(host.deps.store, run)) === 'unreachable';
  const detail = { transcriptPath, terminalRecord, leaveBehind, events, verbose, usage, limit };
  printRunDetail(run, {
    ...detail,
    requestedBy: origin,
    throughput: throughputReport,
    capacityWait: capacityWait ?? undefined,
    subRuns,
    elsewhere,
    blockedParentOwnerLost,
  });
  return 0;
}

async function writeWorkflowGetJson(
  run: WorkflowRun & {
    requested_by: RequestedBy;
    usage: RunUsageReport;
    /** The ref `workflow signal --ref` takes for the event wait the run is paused at. */
    event_wait_ref: string | null;
    /** The resource other runs keep the run out of, or null; undefined, so left out, when unread. */
    capacity_wait: ReturnType<typeof capacityWaitJson> | null | undefined;
  },
  transcriptPath: string | null,
  terminalRecord: ReturnType<typeof getTerminalRecord>,
  leaveBehind: LeaveBehind | undefined,
  events: WorkflowEventRow[],
  verbose?: boolean,
  rawEvents?: boolean,
  throughput?: RunThroughput
): Promise<PlainExit> {
  // Unlike attention streams, this individual read may include the recorded error.
  const reason = terminalReason(terminalRecord);
  const why = reason.length > 0 ? { reason } : {};
  if (!verbose) {
    await writeJsonLine({
      ...run,
      ...(throughput ? { throughput } : {}),
      transcript_path: transcriptPath,
      terminal_record: terminalRecord,
      ...why,
      ...noticesField(events),
      ...(leaveBehind ? { leave_behind: leaveBehind } : {}),
    });
    return 0;
  }

  const parseWarnings = readParseWarningEvents(events);
  const output = rawEvents
    ? {
        ...run,
        ...(throughput ? { throughput } : {}),
        transcript_path: transcriptPath,
        terminal_record: terminalRecord,
        ...why,
        events,
      }
    : {
        ...run,
        ...(throughput ? { throughput } : {}),
        transcript_path: transcriptPath,
        terminal_record: terminalRecord,
        ...why,
        ...noticesField(events),
        nodes: buildNodeSummaries(events),
        ...loopRoundsField(run, events),
        // Keys the engine dropped from this run's YAML (#2213). Surfaced as a
        // named field rather than leaving the caller to scan raw events.
        ...(parseWarnings.length > 0 ? { parseWarnings } : {}),
      };
  await writeJsonLine(output);
  return 0;
}

/** A run that looped carries `loop_rounds`; one that did not reads as before. */
function loopRoundsField(run: WorkflowRun, events: WorkflowEventRow[]) {
  const rounds = buildLoopRounds(run, events);
  return rounds.length > 0 ? { loop_rounds: rounds } : {};
}

/** A run with notices carries them, oldest first; one without reads as before. */
function noticesField(events: WorkflowEventRow[]) {
  const notices = readWorkflowNotices(events);
  return notices.length > 0 ? { notices } : {};
}

async function readGetHistory(
  host: CliReaders,
  run: WorkflowRun,
  json: boolean | undefined,
  rawEvents: boolean | undefined,
  throughput: boolean | undefined
) {
  // The terminal record is persisted in the event log, including for default get.
  let events: WorkflowEventRow[];
  let terminalRecord;
  try {
    events = await listRunEvents(host, run.id, rawEvents ?? false);
    terminalRecord = getTerminalRecord(run.status, events);
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, runId: run.id }, 'cli.workflow_get_events_failed');
    if (json) {
      // `--json` turns logs off, so the cause, such as a lost table and its repair, goes here.
      await writeJsonLine({
        ok: false,
        runId: run.id,
        error: 'workflow_events_unavailable',
        message: err.message,
      });
    } else {
      console.log(`Workflow run events unavailable: ${run.id} (see logs)`);
    }
    return undefined;
  }

  let throughputReport: RunThroughput | undefined;
  if (throughput) {
    try {
      throughputReport = runThroughput(run.id, events);
    } catch (error) {
      const message = `Cannot compute throughput for run ${run.id}: ${error instanceof Error ? error.message : String(error)}`;
      if (json) await writeJsonLine({ ok: false, runId: run.id, error: message });
      else console.log(message);
      return undefined;
    }
  }

  return { events, terminalRecord, throughputReport };
}
