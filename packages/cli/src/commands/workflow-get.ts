import type { CliReaders } from '../utils/command-host';
import { eventWaitRef } from '@archon/workflows/attention-queue';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import {
  buildLoopRounds,
  getTerminalRecord,
  terminalReason,
} from '@archon/workflows/terminal-record';
import { runThroughput, type RunThroughput } from '@archon/workflows/throughput';
import { readRunUsageReport } from '@archon/workflows/run-usage-read';
import type { ResourceStartRequestInspection } from '@archon/workflows/resource-start-store';
import { isFullRunId } from '@archon/core/workflows/run-id';
import { readRunLimit } from '@archon/workflows/node-record-reader';
import type { RunUsageReport } from '@archon/workflows/schemas/run-usage-report';
import { readWorkflowNotices } from '@archon/workflows/workflow-notice';
import { buildNodeSummaries, listRunEvents } from './workflow-node-summaries';
import { writeJsonLine } from '../utils/stdout';
import { requestedBy, type RequestedBy } from '../utils/requested-by';
import { getLog, resolveRunIdArg, resolveRunTranscriptPath } from './workflow-shared';
import {
  type QueuedStart,
  queuedStartJson,
  queuedStartLines,
  readQueuedStart,
} from './queued-start-text';
import {
  buildLeaveBehind,
  type LeaveBehind,
  printRunDetail,
  readParseWarningEvents,
} from './workflow-inspect';

/** What a run id names: its run, a start still queued, or no run and how its start ended. */
type GetTarget =
  | { kind: 'run'; run: WorkflowRun }
  | { kind: 'queued'; queued: QueuedStart }
  | {
      kind: 'missing';
      start?: Exclude<ResourceStartRequestInspection['status'], 'queued' | 'admitted'>;
    };

/**
 * Read what `id` names. A start's id is its run's id before the run exists, so an id with no
 * run is looked up as a start. Only a full id is: a request is never found by a prefix, and
 * PostgreSQL refuses one that is not a UUID.
 */
async function readGetTarget(store: CliReaders['deps']['store'], id: string): Promise<GetTarget> {
  const run = await store.getWorkflowRun(id);
  if (run) return { kind: 'run', run };
  const request = isFullRunId(id) ? await store.getResourceStartRequest(id) : null;
  if (request === null) return { kind: 'missing' };
  if (request.status === 'queued')
    return { kind: 'queued', queued: await readQueuedStart(store, request) };
  if (request.status !== 'admitted') return { kind: 'missing', start: request.status };
  // A drain admitted it between the two reads, so its run exists now.
  const admitted = await store.getWorkflowRun(id);
  return admitted ? { kind: 'run', run: admitted } : { kind: 'missing' };
}

/** Print an id that names no run; exits 0 for a queued start, which exists and waits. */
async function printRunless(
  target: Exclude<GetTarget, { kind: 'run' }>,
  runId: string,
  json: boolean | undefined
): Promise<number> {
  if (target.kind === 'queued') {
    if (json) await writeJsonLine(queuedStartJson(target.queued));
    else console.log(queuedStartLines(target.queued).join('\n'));
    return 0;
  }
  // Not-found exits non-zero so `get <id> && ...` and CI checks see the
  // failure (the JSON envelope already carries ok:false for parsers).
  const message =
    target.start === undefined ? undefined : `Its start was ${target.start}, so no run exists.`;
  if (json)
    await writeJsonLine({ ok: false, runId, error: 'not_found', ...(message ? { message } : {}) });
  else console.log([`Workflow run not found: ${runId}`, ...(message ? [message] : [])].join('\n'));
  return 1;
}

/**
 * Show detail for a single workflow run by ID (any status), or for a start still queued under
 * that id (`queued-start-text`).
 *
 * Unlike `status` (active runs only), this resolves one run regardless of
 * status — so an agent can answer "did the review pass?" for a completed/failed
 * run. `--verbose` adds the per-node summary and each loop round; `--json` emits the
 * raw run plus its `notices` when it has any, and `nodes` and, for a run that looped,
 * `loop_rounds` when verbose (`--events` selects raw event rows instead).
 *
 * `runId` may be the short id printed by `workflow runs` (see resolveRunIdArg).
 */
export async function workflowGetCommand(
  host: CliReaders,
  runId: string,
  json?: boolean,
  verbose?: boolean,
  cwd?: string,
  rawEvents?: boolean,
  throughput?: boolean
): Promise<number> {
  let target: GetTarget;
  try {
    const resolvedId = await resolveRunIdArg(host, runId, cwd, 'refuse-outside-project');
    target = await readGetTarget(host.deps.store, resolvedId);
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
      { ...run, requested_by: origin, usage, event_wait_ref: eventWaitRef(run) ?? null },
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
  const detail = { transcriptPath, terminalRecord, leaveBehind, events, verbose, usage, limit };
  printRunDetail(run, { ...detail, requestedBy: origin, throughput: throughputReport });
  return 0;
}

async function writeWorkflowGetJson(
  run: WorkflowRun & {
    requested_by: RequestedBy;
    usage: RunUsageReport;
    /** The ref `workflow signal --ref` takes for the event wait the run is paused at. */
    event_wait_ref: string | null;
  },
  transcriptPath: string | null,
  terminalRecord: ReturnType<typeof getTerminalRecord>,
  leaveBehind: LeaveBehind | undefined,
  events: WorkflowEventRow[],
  verbose?: boolean,
  rawEvents?: boolean,
  throughput?: RunThroughput
): Promise<number> {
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
