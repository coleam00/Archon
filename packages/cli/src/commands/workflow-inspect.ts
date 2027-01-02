import { tellOperator } from '@archon/paths/operator-warning';
import { runStatusText, runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import { formatAge, formatDuration } from '@archon/paths/duration';
import { runThroughputLines } from './workflow-throughput';
import * as archonPaths from '@archon/paths';
import { listRunArtifacts, resolveRunArtifactsDir } from '@archon/paths/run-artifacts';
import type { CliReaders } from '../utils/command-host';
import {
  activeNodeLabels,
  type DashboardWorkflowRun,
} from '@archon/workflows/schemas/workflow-run-listing';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import type {
  RunWaitResult,
  UnknownOwnerLiveness,
} from '@archon/core/services/run-attention-watch';
import {
  displayedRunOutcome,
  readRunStopReason,
  runAttention,
} from '@archon/workflows/schemas/workflow-run';
import { operatorPause } from '@archon/workflows/schemas/operator-pause';
import {
  pendingScheduledResume,
  readWorkflowWaitContext,
} from '@archon/workflows/schemas/run-wait';
import type { NamedRunRead } from '@archon/core/workflows/run-read';
import { describeRerunRequest, readRerunRequests } from '@archon/workflows/schemas/run-rerun';
import { readIgnoredKeys, type RunRead } from '@archon/workflows/run-document';
import { eventWaitLines } from './event-wait-text';
import {
  firstFailedNodeState,
  terminalReason,
  type getTerminalRecord,
} from '@archon/workflows/terminal-record';
import { shortError } from '@archon/workflows/short-error';
import type {
  WorkflowRun,
  WorkflowRunStatus,
  ExecutionOwnerRecord,
} from '@archon/workflows/schemas/workflow-run';
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import { ownerLostMovesText, waitsOnLostText } from '@archon/workflows/owner-lost-text';
import type { RunNeeds } from '@archon/workflows/run-needs';
import { failedRunWayOnLines } from '@archon/workflows/run-failed-text';
import { stopFactsLines } from '@archon/workflows/stop-facts-text';
import { runNeedLines } from '@archon/workflows/run-needs-text';
import { waitedElsewhereText } from '@archon/workflows/owner-elsewhere-text';
import { waitedRunIdNeedsText, type RunNeedsReaders } from './workflow-run-needs';
import { writeJsonLine, writeStderr } from '../utils/stdout';
import { getLog } from './workflow-shared';
import {
  endedStartLines,
  type MissingTarget,
  missingRunLines,
  missingRunRefusal,
} from './run-target';
import { missingStartField, type StartInWait } from '@archon/core/workflows/start-state';
import { readListedProject } from '@archon/core/operations/listed-projects';
import { readWaitingStart, waitingStartDocument } from '@archon/core/workflows/waiting-start-read';
import { startLabel, waitingStartLines } from './queued-start-text';
import { capacityWaitLines } from './capacity-wait-text';
import { archonLines } from './workflow-archon-text';
import { definitionLines } from './workflow-definitions-text';
import {
  readWorkflowNotices,
  type RecordedWorkflowNotice,
} from '@archon/workflows/workflow-notice';
import { formatUsageReport } from '@archon/workflows/run-usage-format';
import { stallMessageLine } from './workflow-run-output';
import {
  formatFanOutOutcome,
  fetchVerboseEvents,
  loopRoundLines,
  verboseNodeLines,
} from './workflow-node-summaries';

function printLines(lines: readonly string[]): void {
  for (const line of lines) console.log(line);
}

function noticeLines(notices: readonly RecordedWorkflowNotice[]): string[] {
  return notices.map(notice => {
    const labels = Object.entries(notice.labels).map(([key, value]) => `${key}=${value}`);
    return `  Notice: ${[notice.text, ...(labels.length > 0 ? [labels.join(' ')] : [])].join('  ')} (${formatAge(notice.at)} ago)`;
  });
}

/** The item line of a printed run, or nothing for a run on none. */
function printItemLine(itemKey: string | null | undefined): void {
  if (itemKey != null) console.log(`  Item:   ${itemKey}`);
}

export async function printStatusRun(
  host: CliReaders,
  run: DashboardWorkflowRun,
  verbose: boolean | undefined,
  notice: RecordedWorkflowNotice | undefined,
  ownerText: string | undefined,
  needs: RunNeeds
): Promise<void> {
  console.log(`  ID:     ${run.id}`);
  console.log(`  Name:   ${run.workflow_name}`);
  printItemLine(run.item_key);
  console.log(`  Path:   ${run.working_path ?? '(none)'}`);
  console.log(`  Status: ${runStatusText(run)}`);
  if (ownerText !== undefined) console.log(`  Owner:  ${ownerText}`);
  const lines = runNeedLines(CLI_WORKFLOW_SURFACE, run, needs, {
    // The sub-runs are listed beside their parent.
    subRuns: 'when_quiet',
    ownerLostSaid: ownerText !== undefined,
  });
  for (const line of lines) console.log(`  ${line}`);
  printLines(eventWaitLines(run));
  await printStallMessages(host, run.id, needs);
  const outcome = displayedRunOutcome(run);
  if (outcome !== null) console.log(`  Authored outcome: ${outcome}`);
  printLines(definitionLines(run));
  console.log(runTimeLine(run));
  // The run's own latest account of what it is doing or did.
  if (notice !== undefined) printLines(noticeLines([notice]));
  if (run.active_nodes.length > 0) {
    console.log(
      `  Active node${run.active_nodes.length === 1 ? '' : 's'}: ${activeNodeLabels(run).join(', ')}`
    );
  }

  if (verbose) {
    const events = await fetchVerboseEvents(host, run.id);
    if (events === undefined) console.log('  (node events unavailable)');
    else printLines(verboseNodeLines(events));
  }

  console.log('');
}

/** The engine's messages to a running run's stalled sessions: a CLI fact, not advice. */
async function printStallMessages(
  host: CliReaders,
  runId: string,
  { items }: RunNeeds
): Promise<void> {
  const stalledSteps = new Set(
    items.flatMap(item => (item.kind === 'stalled' ? [item.run.node] : []))
  );
  if (stalledSteps.size === 0) return;
  for (const line of await stallMessageStatusLines(host, runId, stalledSteps)) console.log(line);
}

/** The engine's latest message to each step that has stalled calls now; other steps' history is left out. */
async function stallMessageStatusLines(
  host: CliReaders,
  runId: string,
  stalledSteps: ReadonlySet<string>
): Promise<string[]> {
  let rows: WorkflowEventRow[];
  try {
    rows = (await host.deps.store.listEventsForRuns([runId], ['stall_message'])).get(runId) ?? [];
  } catch (error) {
    getLog().warn({ err: error as Error, runId }, 'cli.stall_messages_fetch_failed');
    tellOperator(
      `Could not read the engine's messages to run ${runId}'s stalled sessions: ${(error as Error).message}`
    );
    return ['  Engine: messages to stalled sessions unavailable'];
  }
  const latest = new Map<string, WorkflowEventRow>();
  for (const row of rows)
    if (row.step_name !== null && stalledSteps.has(row.step_name)) latest.set(row.step_name, row);
  return [...latest.values()].flatMap(row => {
    const line = stallMessageLine(row);
    return line === undefined ? [] : [`  Engine: ${line} (${formatAge(row.created_at)} ago)`];
  });
}

/**
 * What `workflow wait` ends with: the run's own result, a deadline before the run existed, or no
 * run, with how its start ended when it had one. `runId` is null for a start an
 * older binary recorded without an id.
 */
export type WaitOutcome =
  | Exclude<RunWaitResult, { kind: 'not_found' }>
  | { kind: 'deadline'; runId: string | null; observedStatus: StartInWait['kind'] }
  | { kind: 'not_found'; runId: string | null; start?: MissingTarget['start'] };

export async function writeWaitOutcome(
  host: RunNeedsReaders,
  runId: string,
  resolvedId: string,
  result: WaitOutcome,
  json: boolean | undefined
): Promise<void> {
  if (json) await writeJsonLine(waitOutcomePayload(runId, resolvedId, result));
  else console.log(await waitOutcomeText(host, resolvedId, result));
}

/**
 * The `--json` value `workflow wait` prints for one run: `runId` is the id as the caller gave it,
 * null for a start on an item that an older binary recorded without an id.
 */
export function waitOutcomePayload(
  runId: string | null,
  resolvedId: string | null,
  result: WaitOutcome
) {
  if (result.kind === 'not_found')
    return {
      ok: false,
      runId,
      action: 'wait',
      ...missingStartField(result),
      refusal: missingRunRefusal(resolvedId, result),
    } as const;
  return {
    ok: true,
    action: 'wait',
    runId: resolvedId,
    result: result.kind,
    ...(result.kind === 'attention' ? { attention: result.attention } : {}),
    ...('observedStatus' in result ? { observedStatus: result.observedStatus } : {}),
    ...(result.kind === 'owner_elsewhere' ? { elsewhere: result.elsewhere } : {}),
  } as const;
}

/**
 * The human-readable answer: the run and what it needs, as `workflow get` says it, or why there is
 * no run. `name` says what was waited on when it has no run id (`startLabel`).
 */
export async function waitOutcomeText(
  host: RunNeedsReaders,
  watchedRunId: string | null,
  result: WaitOutcome,
  name?: string
): Promise<string> {
  if (result.kind !== 'attention') return otherOutcomeText(watchedRunId, result, name);
  const { attention } = result;
  return attention.kind === 'terminal'
    ? `Run ${watchedRunId} ${attention.status}.`
    : waitedRunIdNeedsText(host, watchedRunId, attention.runId);
}

function otherOutcomeText(
  watchedRunId: string | null,
  result: Exclude<WaitOutcome, { kind: 'attention' }>,
  name = `run ${watchedRunId}`
): string {
  switch (result.kind) {
    case 'deadline':
      return `Timed out waiting on ${name} — still ${result.observedStatus}.`;
    case 'aborted':
      return `Stopped waiting on run ${watchedRunId}.`;
    case 'not_found':
      return (
        watchedRunId === null
          ? [`No run came of ${name}.`, ...endedStartLines(result)]
          : missingRunLines(watchedRunId, result)
      ).join('\n');
    case 'owner_lost':
      return (
        `Run ${watchedRunId} lost its execution owner while still ${result.observedStatus}. ` +
        (result.lost.id === result.runId ? '' : `It ${waitsOnLostText(result.lost)}. `) +
        `The run was not changed. After verifying its work has stopped, ${ownerLostMovesText(result.lost)}`
      );
    case 'owner_elsewhere':
      return waitedElsewhereText(watchedRunId, result.elsewhere);
  }
}

/**
 * Say once, on stderr, that the wait is now watching the run. A wait on a start that waits
 * says so first (`announceWaitStart`), as there is no run to watch yet.
 *
 * Until this line the command is completely silent, and neither a human nor a host
 * can tell an attached wait from one still resolving the id — or from one that died
 * on the way. It also fixes the instant the watch began: a transition after this line
 * reached the caller as a wake, where the same transition before it would have been
 * an ordinary read of an already-settled row.
 *
 * stderr, not stdout, because `--json` promises exactly one document on stdout. The
 * shape follows the same split as the answer itself: the JSON envelope for a machine,
 * one plain sentence for a person.
 *
 * Through `writeStderr` rather than `console.error`/`console.warn`, and awaited: this
 * line exists to tell a host when the watch began, and `console.error` to a pipe whose
 * reader has gone is a silent no-op under Bun. A line that can vanish without a trace
 * cannot carry an ordering.
 */
export function announceWaitAttached(
  watchedRunId: string,
  observedStatus: WorkflowRunStatus,
  json?: boolean,
  ownerLiveness?: UnknownOwnerLiveness
): Promise<void> {
  const recordedOwner = ownerLiveness?.recordedOwner;
  const text = ownerLiveness ? ` ${describeUnknownOwner(recordedOwner)}` : '';
  return announceWaiting(watchedRunId, observedStatus, json, text, {
    ...(ownerLiveness ? { ownerLiveness: ownerLiveness.kind } : {}),
    ...(recordedOwner ? { recordedOwner } : {}),
  });
}

/**
 * Say on stderr that the wait is waiting for a start's run, and what the start waits for: under
 * `--json` as `workflow get --json` describes the start.
 */
export async function announceWaitStart(
  host: CliReaders,
  waiting: StartInWait,
  json?: boolean
): Promise<void> {
  const start = await readWaitingStart(host.deps.store, waiting);
  const waited =
    waiting.kind === 'queued'
      ? waiting.request.id
      : (waiting.startId ?? {
          runId: null,
          name: startLabel(waiting.workflow, { ...waiting.start, startId: null }),
        });
  const text = `\n${waitingStartLines(start).join('\n')}`;
  const fields = json
    ? {
        start: waitingStartDocument(
          start,
          await readListedProject(host.records.codebases, waiting.codebaseId)
        ),
      }
    : {};
  return announceWaiting(waited, waiting.kind, json, text, fields);
}

function announceWaiting(
  waited: string | { runId: null; name: string },
  observedStatus: WorkflowRunStatus | StartInWait['kind'],
  json: boolean | undefined,
  text: string,
  fields: Record<string, unknown>
): Promise<void> {
  const { runId, name } =
    typeof waited === 'string' ? { runId: waited, name: `run ${waited}` } : waited;
  const line = json
    ? JSON.stringify({
        ok: true,
        action: 'wait',
        runId,
        result: 'waiting',
        observedStatus,
        ...fields,
      })
    : `Waiting on ${name} — currently ${observedStatus}.${text}`;
  return writeStderr(`${line}\n`);
}

function describeUnknownOwner(owner: ExecutionOwnerRecord | undefined): string {
  if (!owner)
    return 'It records no execution owner, so whether its owner is still alive is unknown.';
  const uid = owner.uid === undefined ? '' : ` (uid ${String(owner.uid)})`;
  return `Its owner ran on host ${owner.host}${uid}, whose endpoint this host cannot reach, so whether it is still alive is unknown.`;
}

/** One line for the checkout a run started from (#3305); `--json` carries the full record. */
export function describeCheckoutBaseline(baseline: WorkflowRun['checkout_baseline']): string {
  if (baseline === null) return '(not recorded)';
  switch (baseline.kind) {
    case 'not_git':
      return 'not a Git checkout';
    case 'unavailable':
      return `checkout unavailable (${baseline.reason})`;
    case 'git': {
      const worktree = baseline.worktree;
      const state =
        worktree.status === 'clean'
          ? 'clean'
          : `dirty: ${String(worktree.staged)} staged, ${String(worktree.unstaged)} unstaged, ${String(worktree.untracked)} untracked` +
            (worktree.content === 'incomplete' ? ', content not fully identified' : '');
      const cut =
        baseline.cutFromCommit !== undefined ? `, branch cut from ${baseline.cutFromCommit}` : '';
      return `${baseline.commit ?? '(unborn branch)'} (${state}${cut})`;
    }
  }
}

/**
 * The `Stopped:` line for a run a signal ended, or null for every other stop reason.
 *
 * Only `process_terminated` gets prose here: it is the one stop reason whose whole
 * point is that the run did not break, so an operator reading `failed` needs to be
 * told. The rest are execution failures the `Error:` line already describes, and
 * inventing operator wording for them is nobody's validated language.
 *
 * SIGINT reaching a foreground process is the terminal's interrupt character, so
 * naming the operator there is a fact. A SIGTERM's sender is genuinely unknown —
 * a supervisor, a shell, a `kill` — and the stop reason is never inferred, so it
 * gets neutral wording and lets the signal do the disambiguating.
 */
export function describeRunStopReason(metadata: Record<string, unknown>): string | null {
  const stopReason = readRunStopReason(metadata);
  if (stopReason?.reason !== 'process_terminated') return null;
  const who = stopReason.signal === 'SIGINT' ? 'the operator' : 'a signal';
  const signal = stopReason.signal === undefined ? '' : ` (${stopReason.signal})`;
  return `interrupted by ${who}${signal}`;
}

/**
 * The artifact files a run left, as `workflow get` prints them: cut at a display cap, with what
 * the walk left out, so a reader is never quietly handed a partial list (#3450).
 */
export interface LeftArtifacts {
  files: string[];
  /** Files under the engine's own artifacts child, summarized rather than listed. */
  internalFiles: number;
  /** The display cap stopped the listing before the run's files ran out. */
  truncated: boolean;
  /** Directories the walk could not read, relative to `$ARTIFACTS_DIR`. */
  unreadable: string[];
}

/** The run's `$ARTIFACTS_DIR`, or null when its output location cannot be resolved. */
export async function findRunArtifactsDir(
  host: CliReaders,
  run: WorkflowRun
): Promise<string | null> {
  const codebase = run.codebase_id
    ? await host.records.codebases.getCodebase(run.codebase_id)
    : null;
  return resolveRunArtifactsDir(run, codebase);
}

/** How many artifact files `workflow get` lists; the rest are reported as truncated (#2747). */
const LEAVE_BEHIND_FILE_CAP = 200;

export async function readLeftArtifacts(
  host: CliReaders,
  run: WorkflowRun
): Promise<LeftArtifacts> {
  const artifactsDir = await findRunArtifactsDir(host, run);
  if (!artifactsDir) return { files: [], internalFiles: 0, truncated: false, unreadable: [] };
  const listing = await listRunArtifacts(artifactsDir, { engineFiles: 'count' });
  return {
    files: listing.paths.slice(0, LEAVE_BEHIND_FILE_CAP),
    internalFiles: listing.engineFiles,
    truncated: listing.paths.length > LEAVE_BEHIND_FILE_CAP,
    unreadable: listing.unreadable.map(({ path }) => path),
  };
}

type TerminalRecord = ReturnType<typeof getTerminalRecord>;

/**
 * How long a run has been going, or for an ended run when it ended and how long it ran: an
 * age that keeps growing after the end reads as a run still at work.
 */
export function runTimeLine(run: {
  started_at: Date | string;
  completed_at: Date | string | null;
}): string {
  if (run.completed_at === null) return `  Age:    ${formatAge(run.started_at)}`;
  const ran = new Date(run.completed_at).getTime() - new Date(run.started_at).getTime();
  return `  Ended:  ${formatAge(run.completed_at)} ago (ran ${formatDuration(ran)})`;
}

/** What the text of `workflow get` says beside the run that was read. */
export interface RunDetailFacts {
  transcriptPath: string | null;
  /** Undefined when they could not be listed. */
  artifacts: LeftArtifacts | undefined;
  /** What the run's end could not start (`refusedStartLines`). */
  refusedStarts: readonly string[];
  verbose: boolean | undefined;
}

/** The text view of `workflow get`, in its fixed line order. */
export function runDetailLines(
  { read, needs }: Extract<NamedRunRead, { kind: 'run' }>,
  { transcriptPath, artifacts, refusedStarts, verbose }: RunDetailFacts
): string[] {
  const { run, events, terminalRecord } = read;
  const outcome = displayedRunOutcome(run);
  // Only a failed run's stop reason describes how it ended. A run can leave 'failed'
  // with the key still set (cancelWorkflowRun abandons a failed run without touching
  // metadata), and the console's runStatusLabel applies the same rule.
  const stopped = run.status === 'failed' ? describeRunStopReason(run.metadata) : null;
  const runError = typeof run.metadata.error === 'string' ? run.metadata.error : undefined;
  return [
    `  ID:     ${run.id}`,
    `  Name:   ${run.workflow_name}`,
    ...requestedByLines(read.requestedBy),
    `  Path:   ${run.working_path ?? '(none)'}`,
    `  Start:  ${describeCheckoutBaseline(run.checkout_baseline)}`,
    ...definitionLines(run),
    ...archonLines(run, events),
    `  Transcript: ${transcriptPath ?? '(unavailable)'}`,
    `  Status: ${runStatusText(run)}`,
    ...(outcome === null ? [] : [`  Authored outcome: ${outcome}`]),
    ...refusedStarts,
    // Why a run that failed, or completed with a failed outcome, ended that way.
    ...terminalReason(terminalRecord).map(reason => `  Reason: ${reason}`),
    runTimeLine(run),
    ...formatUsageReport(read.usage),
    ...runThroughputLines(read.throughput),
    ...pauseLines(run, needs, read.capacityWait),
    ...noticeLines(readWorkflowNotices(events)),
    ...readRerunRequests(events).map(rerun => `  Rerun:  ${describeRerunRequest(rerun)}`),
    ...(stopped ? [`  Stopped: ${stopped}`] : []),
    ...(runError ? [`  Error:  ${runError}`] : []),
    ...failedNodeErrorLines(terminalRecord, runError),
    ...besideLines(run, read.stopFacts),
    ...wayOnLines(run.id, read.wayOn),
    ...terminalRecordLines(terminalRecord),
    ...subRunLines(read.subRuns),
    ...leaveBehindLines(read, artifacts),
    ...(verbose ? verboseLines(run, events) : []),
  ];
}

function verboseLines(run: WorkflowRun, events: RunRead['events']): string[] {
  const ignored = readIgnoredKeys(events);
  return [
    ...(ignored.length === 0
      ? []
      : [
          `  Ignored keys (${String(ignored.length)}):`,
          ...ignored.map(warning => `    - ${warning}`),
        ]),
    ...verboseNodeLines(events),
    ...loopRoundLines(run, events),
  ];
}

/** What is beside a failed run, in the words attention uses. */
function besideLines(run: WorkflowRun, facts: RunRead['stopFacts']): string[] {
  if (facts === undefined) return ['  Beside it: (unavailable)'];
  const lines = stopFactsLines(facts ?? undefined, { project: { codebaseId: run.codebase_id } });
  return lines.length === 0 ? [] : ['  Beside it:', ...lines.map(line => `    ${line}`)];
}

/** How a failed run goes on, in the words attention and the run's document use. */
function wayOnLines(runId: string, wayOn: RunRead['wayOn']): string[] {
  if (wayOn === undefined) return ['  Next: (unavailable)'];
  if (wayOn === null) return [];
  return ['  Next:', ...failedRunWayOnLines(runId, wayOn).map(line => `    ${line}`)];
}

/** Every run this one started directly; nothing for a run that started none. */
function subRunLines(subRuns: RunRead['subRuns']): string[] {
  if (subRuns === undefined) return ['  Sub-runs: (unavailable)'];
  if (subRuns.length === 0) return [];
  return [
    `  Sub-runs (${String(subRuns.length)}):`,
    ...subRuns.map(({ id, workflow, status, nodeId, index }) => {
      const from = [
        ...(nodeId === null ? [] : [`node ${nodeId}`]),
        ...(index === null ? [] : [`item ${String(index)}`]),
      ];
      return `    ${id}  ${workflow}  ${status}${from.length === 0 ? '' : `  (${from.join(', ')})`}`;
    }),
  ];
}

/** The run and node that asked for this run's start, when one did and its receipt reads. */
function requestedByLines(origin: RunRead['requestedBy']): string[] {
  if (!origin) return [];
  const node = origin.nodePath ? ` (node ${origin.nodePath})` : '';
  return [`  Requested by: run ${origin.runId}${node}`];
}

/**
 * The whole error of the node the reason is taken from, where the reason shortened it and the
 * run's own error does not hold it, such as on a run an older version recorded.
 */
function failedNodeErrorLines(terminalRecord: TerminalRecord, runError = ''): string[] {
  if (terminalRecord?.status !== 'failed') return [];
  const failed = firstFailedNodeState(terminalRecord);
  if (failed?.error === undefined || runError.includes(failed.error)) return [];
  if (shortError(failed.error, terminalRecord.run_id) === failed.error) return [];
  return [`  Error of node '${failed.node_id}': ${failed.error}`];
}

/**
 * What a paused or running run needs and how to answer it, then the CLI's own facts beside
 * it: an event or time wait, an answered attention wait, and a failed run's scheduled
 * resume. A run ready to continue while other runs keep it out of its resource is past its wait,
 * so the resource is all it waits for.
 */
function pauseLines(
  run: WorkflowRun,
  needs: RunNeeds,
  capacityWait: RunRead['capacityWait']
): string[] {
  if (capacityWait) return capacityWaitLines(capacityWait).map(line => `  ${line}`);
  const needed = runNeedLines(CLI_WORKFLOW_SURFACE, run, needs, { subRuns: 'always' });
  const resume = pendingScheduledResume(run);
  return [
    ...needed.map(line => `  ${line}`),
    ...waitLines(run),
    ...(resume === undefined
      ? []
      : [
          `  Resume: scheduled for ${resume.resumeAt} (attempt ${String(resume.attempt)}/${String(resume.maxAttempts)})`,
        ]),
  ];
}

/** The waits the shared attention lines do not describe: event, time, and an attention wait's occurrence or answer. */
function waitLines(run: WorkflowRun): string[] {
  // A wait beside an operator's pause is history, and the wait of a run asked to stop is withdrawn.
  if (operatorPause(run)?.state === 'paused' || runStopRequest(run) !== undefined) return [];
  const wait = run.status === 'paused' ? readWorkflowWaitContext(run.metadata.wait) : undefined;
  switch (wait?.kind) {
    case 'attention': {
      const attention = runAttention(run);
      return [
        attention?.kind === 'attention'
          ? `  Occurrence: ${attention.occurrence}`
          : `  Wait:   answered via ${String(wait.answeredVia)} at ${String(wait.answeredAt)}; awaiting continuation`,
      ];
    }
    case 'event':
      return eventWaitLines(run);
    case 'time':
      return [`  Wait:   until ${wait.resumeAt}`];
    default:
      return [];
  }
}

/** Unfinished fan-out child work under each node of a finished run. */
function terminalFanOutLines(nodes: NonNullable<TerminalRecord>['nodes']): string[] {
  return nodes.flatMap(node => {
    const lines = formatFanOutOutcome(node.fan_out_outcome);
    return lines.length === 0
      ? []
      : [`    Node ${node.node_id}:`, ...lines.map(line => `      ${line}`)];
  });
}

const ARTIFACT_PREVIEW_LIMIT = 20;
const TRUNCATED_LINE = '    Artifact list truncated at the display cap';
const internalFilesLines = (count: number): string[] =>
  count === 0 ? [] : [`    Engine-internal artifact files (not listed): ${String(count)}`];
const previewLines = (paths: readonly string[]): string[] =>
  paths.slice(0, ARTIFACT_PREVIEW_LIMIT).map(path => `      - ${path}`);

function terminalArtifactLines(artifacts: NonNullable<TerminalRecord>['artifacts']): string[] {
  const files = artifacts.files.filter(
    file => !archonPaths.isRunArtifactsEngineEntry('', file.path.split('/')[0])
  );
  return [
    `    Artifacts observed: ${String(artifacts.files.length)}`,
    ...previewLines(files.map(({ path }) => path)),
    ...internalFilesLines(artifacts.files.length - files.length),
    ...(files.length > ARTIFACT_PREVIEW_LIMIT ? [TRUNCATED_LINE] : []),
    ...artifacts.limitations.map(
      limitation =>
        `    Inventory limitation: ${limitation.kind}${limitation.code ? ` ${limitation.code}` : ''} (${limitation.path})`
    ),
  ];
}

function terminalRecordLines(terminalRecord: TerminalRecord): string[] {
  if (!terminalRecord) return ['  Terminal record: (unavailable)'];
  const { first_failed_node: failed, nodes, returns, artifacts } = terminalRecord;
  return [
    '  Terminal record:',
    ...(failed ? [`    First failed node: ${failed}`] : []),
    ...terminalFanOutLines(nodes),
    `    Selected return: ${returns.availability}`,
    ...terminalArtifactLines(artifacts),
  ];
}

/**
 * What a run left (#2747): its branch, its worktree, the runs before and after it, and its
 * artifact files. Without the runs after it or the files nothing is said: a part of the list
 * would read as all of it.
 */
function leaveBehindLines(
  { run, checkout, continuedBy }: RunRead,
  artifacts: LeftArtifacts | undefined
): string[] {
  if (continuedBy === undefined || artifacts === undefined) return [];
  return [
    '  Leave-behind:',
    ...(checkout.branch ? [`    Branch: ${checkout.branch}`] : []),
    ...(checkout.path
      ? [`    Worktree: ${checkout.path} (${checkout.exists ? 'live' : 'gone'})`]
      : []),
    ...(run.adopted_from_run_id ? [`    Adopted from: ${run.adopted_from_run_id}`] : []),
    ...continuedBy.map(({ id }) => `    Adopted by: ${id}`),
    ...leftArtifactLines(artifacts),
  ];
}

function leftArtifactLines({
  files,
  internalFiles,
  truncated,
  unreadable,
}: LeftArtifacts): string[] {
  return [
    ...(files.length === 0
      ? []
      : [
          `    Artifacts (${String(files.length)} files under $ARTIFACTS_DIR):`,
          ...previewLines(files),
          ...(files.length > ARTIFACT_PREVIEW_LIMIT ? ['      …'] : []),
        ]),
    ...internalFilesLines(internalFiles),
    ...(truncated ? [TRUNCATED_LINE] : []),
    ...unreadable.map(
      path => `    Unreadable artifact directory: ${path === '' ? '$ARTIFACTS_DIR' : path}`
    ),
  ];
}
