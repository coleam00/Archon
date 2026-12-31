import { formatAge } from '@archon/paths/duration';
import {
  listedRunThroughput,
  printModelThroughput,
  printListedRunThroughput,
} from './workflow-throughput';
import type { CliReaders } from '../utils/command-host';
import {
  attentionQueueSource,
  projectRefForCodebase,
} from '@archon/core/operations/attention-queue';
import { readOpenWorkRuns } from '@archon/core/operations/open-work';
import { readItem, readItemOfRun } from '@archon/workflows/item-read';
import { startOriginText } from '@archon/workflows/schemas/start-origin-text';
import { itemReadLines } from './workflow-item-text';
import { attentionItemLines } from './workflow-attention-text';
import { followOwner, ownerLostText } from './workflow-follow-owner';
import { refusedStartItems } from '@archon/workflows/queue-items-without-run';
import { drainedHosts } from '@archon/core/workflows/trigger-host';
import {
  activeNodeLabels,
  type DashboardWorkflowRun,
  type ListedWorkflowRun,
} from '@archon/workflows/schemas/workflow-run-listing';
import { describeHolds, withdrawHoldCommand } from '@archon/workflows/schemas/hold';
import { readHeldStarts } from '@archon/core/workflows/live-runs';
import { heldStartLine } from './workflow-held-starts';
import { waitForRunAttention } from '@archon/core/services/run-attention-watch';
import { latestWorkflowNotices } from '@archon/workflows/workflow-notice';
import {
  displayedRunOutcome,
  workflowRunStatusSchema,
} from '@archon/workflows/schemas/workflow-run';
import type { WorkflowRun, WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import { TERMINAL_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import { operatorPause } from '@archon/workflows/schemas/operator-pause';
import { runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import { withRunDetail } from './workflow-node-summaries';
import { runItemsOf } from './workflow-run-items';
import { writeJsonLine, writeStderr } from '../utils/stdout';
import { COMMAND_EXITS, type CommandExit, type PlainExit } from '../utils/exit-codes';
import { CommandRefused, refused } from '../utils/print-refusal';
import { getLog, resolveRunTranscriptPath, RunIdRefusedError } from './workflow-shared';
import { describeWaitingStart } from './queued-start-text';
import {
  awaitAdmission,
  missingRunLines,
  missingRunRefusal,
  missingStartField,
  readRunTarget,
  waitingId,
} from './run-target';
import {
  TRANSCRIPT_POLL_INTERVAL_MS,
  type TranscriptFormat,
  type TranscriptReadState,
  transcriptOutput,
  drainTranscript,
  finishTranscriptDecode,
  transcriptUnavailableMessage,
} from './workflow-transcript';
import {
  announceWaitAttached,
  announceWaitStart,
  type WaitOutcome,
  writeWaitOutcome,
} from './workflow-inspect';
import {
  lostOnly,
  printStatusText,
  resolveStatusCodebase,
  statusOwners,
  writeStatusJson,
} from './workflow-status';
import { findRunsCodebase, type RunsCodebase } from './workflow-item-runs';

/** Show active workflow runs for the current project, or every project with `--all`. */
export async function workflowStatusCommand(
  host: CliReaders,
  cwd: string,
  opts: {
    json?: boolean;
    verbose?: boolean;
    rawEvents?: boolean;
    all?: boolean;
    lost?: boolean;
  } = {}
): Promise<void> {
  const codebase = await resolveStatusCodebase(host, cwd, opts.all);
  let runs: DashboardWorkflowRun[];
  let notices: Awaited<ReturnType<typeof latestWorkflowNotices>>;
  try {
    // `--lost` answers "which runs were left behind", so it reads every active run rather
    // than the dashboard's bounded listing.
    const result = await host.operations.getWorkflowStatus({
      ...(codebase ? { codebaseId: codebase.id } : {}),
      every: opts.lost === true,
    });
    runs = result.runs;
    // What each live run last said it is doing, so one read answers "what is running".
    notices = await latestWorkflowNotices(
      host.deps.store,
      runs.map(run => run.id)
    );
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, cwd }, 'cli.workflow_status_failed');
    throw new Error(`Failed to list workflow runs: ${err.message}`);
  }

  const scopeFallback = !opts.all && !codebase;
  const { holds, heldStarts } = await readHeldStarts(host, codebase?.id);
  const owners = await statusOwners(host, runs);
  if (opts.lost) runs = lostOnly(runs, owners);
  if (opts.json) {
    await writeStatusJson(host, runs, owners, notices, scopeFallback, holds, heldStarts, opts);
    return;
  }

  if (scopeFallback) {
    console.log('(not a registered project — showing all runs)');
  }

  if (holds.holds.length > 0) {
    console.log(
      `Holds: ${describeHolds(holds.holds)}. Running runs continue; see archon hold list, withdraw with ${holds.holds.map(withdrawHoldCommand).join(' or ')}.`
    );
    console.log(`\nHeld starts (${String(heldStarts.length)}):`);
    if (heldStarts.length === 0) console.log('  none');
    for (const start of heldStarts) console.log(heldStartLine(start));
  }

  await printStatusText(host, runs, owners, notices, opts);
}

/**
 * Block until a run needs attention, loses its owner, waits for a sub-run gone quiet on another
 * host, or reaches the caller's deadline.
 *
 * The point of the verb: a host that started a run with `--no-follow` waits on one
 * command instead of polling `workflow get`. Exit codes describe the COMMAND, not the
 * run — 0 the run said something, 3 the deadline passed with the run still live, 2 the wait
 * was refused, such as for an id no run has, 1 the wait itself failed. A `failed` or
 * `cancelled` run is still exit 0 with its status on stdout; mapping run state onto the process
 * exit code would make a legitimately cancelled run look like a broken command.
 *
 * A start that is queued, or was sent back to be prepared again, is waited for too: first until a
 * drain admits it, then on its run, the two under one deadline.
 *
 * `runId` may be the short id printed by `workflow runs` (see readRunTarget).
 */
export async function workflowWaitCommand(
  host: CliReaders,
  runId: string,
  json?: boolean,
  cwd?: string,
  timeoutSeconds?: number
): Promise<CommandExit<'workflow wait'>> {
  let waited: { resolvedId: string; result: WaitOutcome };
  try {
    waited = await waitForTarget(host, runId, json, cwd, timeoutSeconds);
  } catch (error) {
    const err = error as Error;
    if (err instanceof RunIdRefusedError)
      throw refused('workflow wait', err.refusal, {
        beside: { runId, action: 'wait' },
        text: `Error: Failed to wait for workflow run: ${err.message}`,
      });
    getLog().error({ err, runId }, 'cli.workflow_wait_failed');
    // In --json mode never throw — emit one parseable {ok:false} line (same contract
    // as `get` and the write commands) so a parsing agent always gets JSON.
    if (json) {
      await writeJsonLine({ ok: false, runId, action: 'wait', error: err.message });
      return 1;
    }
    throw new Error(`Failed to wait for workflow run: ${err.message}`);
  }

  const { resolvedId, result } = waited;
  if (result.kind === 'not_found') {
    const refusal = missingRunRefusal(resolvedId, result);
    throw refused('workflow wait', refusal, {
      beside: { runId, action: 'wait', ...missingStartField(result) },
      text: refusal.message,
      to: 'stdout',
    });
  }
  await writeWaitOutcome(runId, resolvedId, result, json);

  // 3 keeps "the run is still live" distinguishable from both a real answer (0) and a
  // broken wait (1).
  return result.kind === 'deadline' ? COMMAND_EXITS['workflow wait'].deadline.code : 0;
}

/** Wait until the start is admitted when `runId` names one that waits, then on the run. */
async function waitForTarget(
  host: CliReaders,
  runId: string,
  json: boolean | undefined,
  cwd: string | undefined,
  timeoutSeconds: number | undefined
): Promise<{ resolvedId: string; result: WaitOutcome }> {
  // No timeout by default: a wait that ends on its own clock would answer a
  // question only the run can answer.
  let deadlineMs = timeoutSeconds === undefined ? undefined : timeoutSeconds * 1000;
  let target = await readRunTarget(host, runId, cwd);
  if (target.kind === 'queued' || target.kind === 'pending') {
    const deadlineAt = deadlineMs === undefined ? undefined : Date.now() + deadlineMs;
    await announceWaitStart(host.deps.store, target, json);
    target = await awaitAdmission(host, target, deadlineAt);
    if (deadlineAt !== undefined) deadlineMs = Math.max(0, deadlineAt - Date.now());
  }
  if (target.kind === 'missing')
    return { resolvedId: runId, result: { kind: 'not_found', runId, start: target.start } };
  if (target.kind !== 'run') {
    const id = waitingId(target);
    return { resolvedId: id, result: { kind: 'deadline', runId: id, observedStatus: target.kind } };
  }
  const { id } = target.run;
  const result = await waitForRunAttention(host.deps.store, id, {
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
    onAttached: (observedStatus, ownerLiveness) =>
      announceWaitAttached(id, observedStatus, json, ownerLiveness),
  });
  return { resolvedId: id, result };
}

/**
 * Print run `runId`'s transcript into `state` as it grows, polling, until `settles` says the run
 * as last read ends the follow, or `signal` aborts; then print what is left and return the run
 * as last read. It changes nothing about the run.
 */
export async function followRunTranscript(
  host: Pick<CliReaders, 'deps'>,
  runId: string,
  transcriptPath: string,
  state: TranscriptReadState,
  settles: (run: WorkflowRun) => boolean | Promise<boolean>,
  signal?: AbortSignal
): Promise<WorkflowRun> {
  for (;;) {
    await drainTranscript(transcriptPath, state);
    const run = await host.deps.store.getWorkflowRun(runId);
    if (!run) throw new Error(`Workflow run disappeared while following it: ${runId}`);
    if (signal?.aborted || (await settles(run))) {
      await drainTranscript(transcriptPath, state);
      return run;
    }
    await new Promise<void>(resolvePoll => {
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolvePoll();
      };
      const timer = setTimeout(done, TRANSCRIPT_POLL_INTERVAL_MS);
      signal?.addEventListener('abort', done);
    });
  }
}

/**
 * The run whose transcript `workflow logs` prints. A start that waits has none yet: a follower
 * waits until it is admitted, any other reader is told so. Undefined, with the reason on
 * stderr, when there is no run to read.
 */
async function readTranscriptRun(
  host: CliReaders,
  runId: string,
  follow: boolean,
  cwd: string | undefined
): Promise<WorkflowRun | undefined> {
  let target = await readRunTarget(host, runId, cwd);
  if (target.kind === 'queued' || target.kind === 'pending') {
    const { lines } = await describeWaitingStart(host.deps.store, target);
    if (!follow)
      lines.push(
        `It has no transcript until it starts. Wait for it with: archon workflow logs ${waitingId(target)} --follow`
      );
    await writeStderr(`${lines.join('\n')}\n`);
    if (!follow) return undefined;
    target = await awaitAdmission(host, target);
  }
  if (target.kind === 'run') return target.run;
  await writeStderr(`${missingRunLines(runId, target).join('\n')}\n`);
  return undefined;
}

/** Print or follow one run's append-only JSONL transcript, verbatim or as text, without mutating the run. */
export async function workflowLogsCommand(
  host: CliReaders,
  runId: string,
  follow: boolean,
  cwd?: string,
  format: TranscriptFormat = 'jsonl'
): Promise<PlainExit> {
  let resolvedId = runId;
  try {
    let run = await readTranscriptRun(host, runId, follow, cwd);
    if (!run) return 1;
    resolvedId = run.id;

    const transcriptPath = await resolveRunTranscriptPath(host, run);
    if (!transcriptPath) {
      await writeStderr(`Transcript path is unavailable for workflow run ${run.id}.\n`);
      return 1;
    }

    const state: TranscriptReadState = {
      offset: 0,
      decoder: new TextDecoder(),
      output: transcriptOutput(format),
    };

    if (!follow) {
      const exists = await drainTranscript(transcriptPath, state);
      if (!exists || state.offset === 0) {
        await writeStderr(`${transcriptUnavailableMessage(run, transcriptPath, false)}\n`);
        return 1;
      }
      await finishTranscriptDecode(state);
      return 0;
    }

    await writeStderr(`Following transcript: ${transcriptPath}\n`);
    const lostOwner = followOwner(host);
    // It stays attached, as across a pause: the run may be resumed, or abandoned.
    let saidLost = false;
    run = await followRunTranscript(host, resolvedId, transcriptPath, state, async read => {
      if (TERMINAL_WORKFLOW_STATUSES.includes(read.status)) return true;
      const lost = await lostOwner(read);
      if (lost !== undefined && !saidLost)
        await writeStderr(`${ownerLostText(read, lost)}\nStill following.\n`);
      saidLost = lost !== undefined;
      return false;
    });
    if (state.offset === 0) {
      await writeStderr(`${transcriptUnavailableMessage(run, transcriptPath, true)}\n`);
      return 1;
    }
    await finishTranscriptDecode(state);
    return 0;
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, runId: resolvedId }, 'cli.workflow_logs_failed');
    await writeStderr(`Failed to read workflow transcript: ${err.message}\n`);
    return 1;
  }
}

export { workflowGetCommand } from './workflow-get';

/**
 * List recent workflow runs for the current project (all statuses, cwd-scoped).
 *
 * Complements `status` (active-only): resolves the codebase from `cwd` the same
 * way `workflow run` does, then lists that project's recent runs of every
 * status. Outside chat, `--all` lists across all projects;
 * `--status` filters to one status; `--limit` caps the count (default 20).
 * `--json --verbose` adds each run's `nodes` and `attention` (see `withRunDetail`).
 */
export async function workflowRunsCommand(
  host: CliReaders,
  cwd: string,
  opts: RunsOptions = {}
): Promise<PlainExit> {
  if (opts.open && opts.status) {
    return refuseRuns(
      opts,
      new Error('--open and --status are mutually exclusive: the inbox is failed runs only.')
    );
  }
  const statusFilter = parseRunsStatus(opts.status);
  if (statusFilter instanceof Error) return refuseRuns(opts, statusFilter);
  if (opts.itemOf !== undefined) {
    if (opts.item !== undefined)
      return refuseRuns(opts, new Error('--item and --item-of are mutually exclusive.'));
    return await readItemOfRunCommand(host, opts.itemOf, opts);
  }
  const codebase = await findRunsCodebase(host, cwd, opts);
  if (codebase instanceof Error) return refuseRuns(opts, codebase);
  // The open-work inbox contains failed runs with no adopter or holding item end.
  try {
    if (opts.item !== undefined) return await readItemCommand(host, opts.item, opts, codebase);
    if (opts.open) return await listOpenWorkRuns(host, opts, codebase);
    return await listRecentRuns(host, cwd, opts, codebase, statusFilter);
  } catch (error) {
    if (!opts.throughput || error instanceof CommandRefused) throw error;
    return refuseRuns(
      opts,
      new Error(
        `Failed to read workflow throughput: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      )
    );
  }
}

interface RunsOptions {
  throughput?: boolean;
  json?: boolean;
  all?: boolean;
  status?: string;
  limit?: number;
  open?: boolean;
  /** Read this item in the project: its runs, open questions and answers. */
  item?: string;
  /** Read the item this run belongs to, in whichever project it is. */
  itemOf?: string;
  verbose?: boolean;
}

/** --json never throws — emit one parseable {ok:false} line (write-command contract). */
async function refuseRuns(
  opts: RunsOptions,
  error: Error,
  jsonMessage = error.message
): Promise<PlainExit> {
  if (!opts.json) throw error;
  await writeJsonLine({ ok: false, error: jsonMessage });
  return 1;
}

function parseRunsStatus(status: string | undefined): WorkflowRunStatus | undefined | Error {
  if (!status) return undefined;
  const parsed = workflowRunStatusSchema.safeParse(status);
  if (parsed.success) return parsed.data;
  return new Error(
    `Invalid --status '${status}'. Valid: ${workflowRunStatusSchema.options.join(', ')}.`
  );
}

/** Read one item: its runs, open questions and answers (`readItem`), oldest first. */
async function readItemCommand(
  host: CliReaders,
  item: string,
  opts: RunsOptions,
  codebase: RunsCodebase
): Promise<PlainExit> {
  if (!codebase) {
    return refuseRuns(opts, new Error('--item reads an item in one registered project.'));
  }
  const project = projectRefForCodebase(codebase);
  const read = await readItem(
    attentionQueueSource(host.deps.store, host.records.isolation),
    project.key,
    item
  );
  if (read === null) {
    // Nothing has written the item; a start refused before it was accepted may have been for it.
    const refusedStarts = (await refusedStartItems(host.deps.store)).filter(
      start => start.project?.codebaseId === codebase.id && start.start.itemKey === item
    );
    const message =
      refusedStarts.length === 0
        ? `No item '${item}' in project ${project.name}.`
        : `No item '${item}' in project ${project.name}: no accepted start has named it. Refused starts for it:\n${refusedStarts
            .map(start => attentionItemLines(start, 'brief').join('\n'))
            .join('\n')}`;
    throw refused(
      'workflow runs',
      { code: 'unknown_item', message },
      { beside: { item, refused: refusedStarts }, text: message }
    );
  }
  if (opts.json) {
    await writeJsonLine(read);
    return 0;
  }
  const served = await drainedHosts(host.deps.store);
  console.log(`\n${itemReadLines(read, served).join('\n')}\n`);
  return 0;
}

/**
 * Read the item a run belongs to (`readItemOfRun`): the host command behind the
 * `archon:script` `item()` export. A run with no item is refused as `no_item`, like an unknown
 * run.
 */
async function readItemOfRunCommand(
  host: CliReaders,
  runId: string,
  opts: RunsOptions
): Promise<PlainExit> {
  const read = await readItemOfRun(
    attentionQueueSource(host.deps.store, host.records.isolation),
    runId
  );
  if (read === null) {
    const message = `Run ${runId} is not on an item, or this store does not know it.`;
    throw refused(
      'workflow runs',
      { code: 'no_item', message },
      { beside: { run: runId }, text: message }
    );
  }
  if (opts.json) {
    await writeJsonLine(read);
    return 0;
  }
  const served = await drainedHosts(host.deps.store);
  console.log(`\n${itemReadLines(read, served).join('\n')}\n`);
  return 0;
}

async function listOpenWorkRuns(
  host: CliReaders,
  opts: RunsOptions,
  codebase: RunsCodebase
): Promise<PlainExit> {
  const runs = await readOpenWorkRuns(host.deps.store, {
    codebaseId: codebase?.id,
    limit: opts.limit ?? 20,
  });
  const report = await listedRunThroughput(host, runs, opts);
  const items = await runItemsOf(host, runs);
  if (opts.json) {
    await writeJsonLine({
      ...(report ? { throughput: report.throughput } : {}),
      runs: items.named(report?.runs ?? (opts.verbose ? await withRunDetail(host, runs) : runs)),
      total: runs.length,
      scopeFallback: !opts.all && !codebase,
    });
    return 0;
  }
  if (runs.length === 0) {
    console.log('No open workflow runs — nothing ended with work on the table.');
    printModelThroughput(report?.throughput);
    return 0;
  }
  console.log(`\nOpen work (${String(runs.length)}):\n`);
  for (const run of runs) {
    printListedRunThroughput(run.id, report?.runs);
    console.log(
      `  ${run.id.slice(0, 8)}  ${items.cell(run.id)}${run.workflow_name}${authoredOutcome(run)}  (${formatAge(run.started_at)})  adopt: workflow run --workflow <name> --project <project> --adopt ${run.id}`
    );
  }
  printModelThroughput(report?.throughput);
  console.log('');
  return 0;
}

async function listRecentRuns(
  host: CliReaders,
  cwd: string,
  opts: RunsOptions,
  codebase: RunsCodebase,
  statusFilter: WorkflowRunStatus | undefined
): Promise<PlainExit> {
  let result;
  try {
    // listDashboardRuns ignores undefined filters (truthy-guarded WHERE clauses),
    // so pass codebaseId/status straight through — no conditional spread needed.
    result = await host.deps.store.listWorkflowRuns({
      codebaseId: codebase?.id,
      status: statusFilter,
      limit: opts.limit ?? 20,
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, cwd }, 'cli.workflow_runs_failed');
    return refuseRuns(opts, new Error(`Failed to list workflow runs: ${err.message}`), err.message);
  }

  // True when project scoping was requested but fell back to the global list
  // (unregistered cwd). The human path prints a note below;
  // surface the same signal in --json so an agent isn't handed a global result
  // it silently mistakes for a project-scoped one.
  const scopeFallback = !opts.all && !codebase;

  const report = await listedRunThroughput(host, result.runs, opts);

  const items = await runItemsOf(host, result.runs);
  if (opts.json) {
    // An events-query failure propagates to the CLI's `{ok:false}` handler, as it does
    // on the `--open` path: runs with silently empty `nodes` would read as unstarted.
    const runs =
      report?.runs ?? (opts.verbose ? await withRunDetail(host, result.runs) : result.runs);
    await writeJsonLine({
      ...result,
      runs: items.named(runs),
      scopeFallback,
      ...(report ? { throughput: report.throughput } : {}),
    });
    return 0;
  }

  if (scopeFallback) console.log('(not a registered project — showing all runs)');
  if (result.runs.length === 0) {
    console.log('No workflow runs found.');
    printModelThroughput(report?.throughput);
    return 0;
  }

  console.log(`\nRecent runs (${result.runs.length} of ${result.total}):\n`);
  for (const run of result.runs) {
    printListedRunThroughput(run.id, report?.runs);
    const activeNodes =
      run.active_nodes.length > 0 ? ` · active node(s): ${activeNodeLabels(run).join(', ')}` : '';
    console.log(
      `  ${run.id.slice(0, 8)}  ${run.status.padEnd(9)}  ${items.cell(run.id)}${run.workflow_name}${runSubject(run)}${activeNodes}${operatorActMark(run)}${authoredOutcome(run)}  (${formatAge(run.started_at)})`
    );
  }
  printModelThroughput(report?.throughput);
  console.log('');
  return 0;
}

const SUBJECT_MAX_LENGTH = 60;

/**
 * What a listed run is about: the first line of its message, or, for a run a binding
 * started with none, why it started. Empty for a run with neither.
 */
function runSubject(run: Pick<ListedWorkflowRun, 'user_message' | 'start_origin'>): string {
  const line = run.user_message.trim().split('\n', 1)[0]?.trim() ?? '';
  if (line !== '')
    return ` · "${line.length > SUBJECT_MAX_LENGTH ? `${line.slice(0, SUBJECT_MAX_LENGTH - 1)}…` : line}"`;
  return run.start_origin === null ? '' : ` · ${startOriginText(run.start_origin)}`;
}

function operatorActMark(run: Pick<WorkflowRun, 'status' | 'metadata'>): string {
  if (runStopRequest(run) !== undefined) return ' · stopping';
  const state = operatorPause(run)?.state;
  return state === 'paused'
    ? ' · paused by an operator'
    : state === 'requested'
      ? ' · pause requested'
      : '';
}

function authoredOutcome(
  run: Pick<WorkflowRun, 'status' | 'outcome' | 'completed_outcome'>
): string {
  const outcome = displayedRunOutcome(run);
  return outcome !== null ? ` · authored outcome: ${outcome}` : '';
}
