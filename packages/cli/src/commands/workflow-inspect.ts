import { runStatusText, runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import { formatAge, formatDuration } from '@archon/paths/duration';
import type { RunThroughput } from '@archon/workflows/throughput';
import { printRunThroughput } from './workflow-throughput';
import { printItemLine } from './workflow-run-items';
import { existsSync, readdirSync, type Dirent } from 'node:fs';
import * as archonPaths from '@archon/paths';
import type { CliReaders } from '../utils/command-host';
import {
  activeNodeLabels,
  type DashboardWorkflowRun,
  type RunOwnerObservation,
} from '@archon/workflows/schemas/workflow-run-listing';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import { join } from 'node:path';
import type {
  RunWaitResult,
  UnknownOwnerLiveness,
} from '@archon/core/services/run-attention-watch';
import {
  displayedRunOutcome,
  isScheduledWorkflowResume,
  isWorkflowWaitContext,
  readRunStopReason,
  runAttention,
} from '@archon/workflows/schemas/workflow-run';
import { operatorPause } from '@archon/workflows/schemas/operator-pause';
import { readRunLimit, type LimitFailure } from '@archon/workflows/node-record-reader';
import { printEventWaitLine } from './event-wait-text';
import {
  childBlockLines,
  runAttentionLines,
  stallActionsLine,
  stalledCallLines,
  unreadableRunLines,
} from '@archon/workflows/attention-text';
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
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { pauseAnswerLines } from '@archon/workflows/pause-answer';
import {
  blockedParentLines,
  ownerElsewhereLines,
  waitedElsewhereText,
} from '@archon/workflows/owner-elsewhere-text';
import type { ElsewhereFacts, UnfinishedSubRun } from '@archon/workflows/owner-observation';
import { writeJsonLine, writeStderr } from '../utils/stdout';
import { getLog } from './workflow-shared';
import {
  endedStartLines,
  type MissingTarget,
  missingRunLines,
  missingStartFields,
  type WaitingStart,
} from './run-target';
import { describeWaitingStart, startLabel } from './queued-start-text';
import type { CapacityWait } from '@archon/workflows/capacity-wait';
import { capacityWaitLines } from './capacity-wait-text';
import { printDefinitions } from './workflow-definitions-text';
import {
  readWorkflowNotices,
  type RecordedWorkflowNotice,
} from '@archon/workflows/workflow-notice';
import { formatUsageReport } from '@archon/workflows/run-usage-format';
import type { RunUsageReport } from '@archon/workflows/schemas/run-usage-report';
import { printRefusedStart, stallMessageLine } from './workflow-run-output';
import { printRequestedBy, type RequestedBy } from '../utils/requested-by';
import {
  formatFanOutOutcome,
  fetchVerboseEvents,
  printLoopRounds,
  printVerboseNodes,
} from './workflow-node-summaries';

function printNotices(notices: readonly RecordedWorkflowNotice[]): void {
  for (const notice of notices) {
    const labels = Object.entries(notice.labels).map(([key, value]) => `${key}=${value}`);
    console.log(
      `  Notice: ${[notice.text, ...(labels.length > 0 ? [labels.join(' ')] : [])].join('  ')} (${formatAge(notice.at)} ago)`
    );
  }
}

/**
 * Attention lines shared by `workflow get` and `workflow status`: a quiet sub-run on another host
 * prints its `owner_elsewhere` lines (stalls give way to it, matching `workflow attention`), and
 * a paused parent blocked on sub-runs delegates to `blockedParentLines`.
 */
function inspectAttentionLines(
  run: WorkflowRun,
  limit: LimitFailure | undefined,
  subRuns: readonly UnfinishedSubRun[],
  elsewhere: ElsewhereFacts | null | undefined,
  blockedParentOwnerLost: boolean | undefined
): string[] {
  if (elsewhere) return ownerElsewhereLines(elsewhere);
  const ownerLost = blockedParentOwnerLost ? { runId: run.id } : undefined;
  return runAttentionLines(CLI_WORKFLOW_SURFACE, run, limit, block =>
    blockedParentLines(block, subRuns, ownerLost)
  );
}

export async function printStatusRun(
  host: CliReaders,
  run: DashboardWorkflowRun,
  verbose: boolean | undefined,
  notice?: RecordedWorkflowNotice,
  owner?: RunOwnerObservation | null,
  inspect?: {
    elsewhere?: ElsewhereFacts | null;
    subRuns?: readonly UnfinishedSubRun[];
    blockedParentOwnerLost?: boolean;
  }
): Promise<void> {
  console.log(`  ID:     ${run.id}`);
  console.log(`  Name:   ${run.workflow_name}`);
  printItemLine(run.item_key);
  console.log(`  Path:   ${run.working_path ?? '(none)'}`);
  console.log(`  Status: ${runStatusText(run)}`);
  // Only a run reported unreachable has a move to name; `unknown` has none.
  const ownerLine =
    owner === 'unreachable'
      ? `unreachable — resume: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', run.id)}   abandon: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id)}`
      : (owner ?? null);
  if (ownerLine !== null) console.log(`  Owner:  ${ownerLine}`);
  const limit = await readRunLimit(host.deps.store, run);
  const attentionLines = inspectAttentionLines(
    run,
    limit,
    inspect?.subRuns ?? [],
    inspect?.elsewhere,
    inspect?.blockedParentOwnerLost
  );
  for (const line of attentionLines) console.log(`  ${line}`);
  printEventWaitLine(run);
  if (!inspect?.elsewhere) await printStallMessages(host, run);
  const outcome = displayedRunOutcome(run);
  if (outcome !== null) console.log(`  Authored outcome: ${outcome}`);
  printDefinitions(run);
  console.log(runTimeLine(run));
  // The run's own latest account of what it is doing or did.
  if (notice !== undefined) printNotices([notice]);
  if (run.active_nodes.length > 0) {
    console.log(
      `  Active node${run.active_nodes.length === 1 ? '' : 's'}: ${activeNodeLabels(run).join(', ')}`
    );
  }

  if (verbose) {
    const { events, failed } = await fetchVerboseEvents(host, run.id, false);
    if (failed) {
      console.log('  (node events unavailable — see logs)');
    }
    printVerboseNodes(events);
  }

  console.log('');
}

/** The engine's messages to a running run's stalled sessions: a CLI fact, not advice. */
async function printStallMessages(host: CliReaders, run: DashboardWorkflowRun): Promise<void> {
  const attention = runAttention(run);
  if (attention?.kind !== 'stalled_tool_calls') return;
  const stalledSteps = new Set(attention.calls.map(call => call.nodeId));
  for (const line of await stallMessageStatusLines(host, run.id, stalledSteps)) console.log(line);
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
    return ['  Engine: messages to stalled sessions unavailable — see logs'];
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
  | { kind: 'deadline'; runId: string | null; observedStatus: WaitingStart['kind'] }
  | { kind: 'not_found'; runId: string | null; start?: MissingTarget['start'] };

export async function writeWaitOutcome(
  runId: string,
  resolvedId: string,
  result: WaitOutcome,
  json: boolean | undefined
): Promise<void> {
  if (json) await writeJsonLine(waitOutcomePayload(runId, resolvedId, result));
  else console.log(formatWaitOutcome(resolvedId, result));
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
      error: 'not_found',
      ...missingStartFields(result),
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
 * The human-readable answer: the run and what it needs, or why there is no run. `name` says what
 * was waited on when it has no run id (`startLabel`).
 */
export function formatWaitOutcome(
  watchedRunId: string | null,
  result: WaitOutcome,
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
        'The run was not changed. After verifying its work has stopped, run: ' +
        spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', result.runId)
      );
    case 'owner_elsewhere':
      return waitedElsewhereText(watchedRunId, result.elsewhere);
    case 'attention':
      break;
  }
  const attention = result.attention;
  switch (attention.kind) {
    case 'stalled_tool_calls':
      return [
        `Run ${attention.runId} is still running; tool calls need attention:`,
        ...stalledCallLines(attention).map(line => `  ${line}`),
        `Inspect with archon workflow logs ${attention.runId}`,
        stallActionsLine(attention.runId),
      ].join('\n');
    case 'terminal':
      return `Run ${watchedRunId} ${attention.status}.`;
    case 'attention':
      return [
        `Run ${watchedRunId} needs attention: ${attention.message}`,
        ...pauseAnswerLines(CLI_WORKFLOW_SURFACE, attention),
      ].join('\n');
    case 'blocked_on_children':
      // Unreachable through the waiter, which resolves every child before returning.
      return [`Run ${watchedRunId}:`, ...childBlockLines(attention)].join('\n');
    case 'usage_limit':
      return (
        `Run ${watchedRunId} hit a provider usage or rate limit and tries again by itself at ` +
        `${attention.resumeAt}.`
      );
    case 'unreadable':
      return [
        `Run ${attention.runId}:`,
        ...unreadableRunLines(CLI_WORKFLOW_SURFACE, attention),
      ].join('\n');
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

/** Say on stderr that the wait is waiting for a start's run, and what the start waits for. */
export async function announceWaitStart(
  store: Parameters<typeof describeWaitingStart>[0],
  waiting: WaitingStart,
  json?: boolean
): Promise<void> {
  const start = await describeWaitingStart(store, waiting);
  const text = `\n${start.lines.join('\n')}`;
  const waited =
    waiting.kind === 'queued'
      ? waiting.request.id
      : (waiting.startId ?? {
          runId: null,
          name: startLabel(waiting.workflow, { ...waiting.start, startId: null }),
        });
  return announceWaiting(waited, waiting.kind, json, text, { start: start.json });
}

function announceWaiting(
  waited: string | { runId: null; name: string },
  observedStatus: WorkflowRunStatus | WaitingStart['kind'],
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
 * Leave-behind view (#2747): what a run concluded and what it left undone —
 * outcome, branch, worktree (live or gone), adoption chain, and its artifact
 * file list. Artifacts resolve through the persisted `output_root` and are
 * read-only here: the adopting run references them via `$ADOPTED_RUN_DIR`, it
 * never writes into them.
 */
export interface LeaveBehind {
  branch?: string;
  worktree?: string;
  worktreeLive?: boolean;
  adopted_from?: string;
  adopted_by: string[];
  artifactFiles: string[];
  artifactFilesOmitted: ArtifactOmissions;
}

/**
 * What the artifact walk left out of `artifactFiles`, so a reader is never
 * quietly handed a partial list (#3450).
 */
interface ArtifactOmissions {
  /** Files under the engine's own artifacts child, summarized rather than listed. */
  internalFiles: number;
  /** The display cap stopped the listing before the run's files ran out. */
  truncated: boolean;
  /** Directories the walk could not read, relative to `$ARTIFACTS_DIR`. */
  unreadable: string[];
}

/**
 * The run's `$ARTIFACTS_DIR`, or null when its output location cannot be resolved.
 *
 * #3097: route the persisted `output_root` through the shared resolver so the
 * same `ARCHON_HOME` containment check every other persisted-root reader
 * enforces applies here. An unresolvable root (out-of-tree persisted value with
 * no codebase row to re-derive from) yields the same null-root refusal the
 * transcript reader exposes.
 */
export async function resolveRunArtifactsDir(
  host: CliReaders,
  run: WorkflowRun
): Promise<string | null> {
  const codebase = run.codebase_id
    ? await host.records.codebases.getCodebase(run.codebase_id)
    : null;
  const root = archonPaths.resolveRunStorageRoot(run, codebase);
  return root ? archonPaths.getRunArtifactsDirForRoot(root, run.id) : null;
}

export async function buildLeaveBehind(host: CliReaders, run: WorkflowRun): Promise<LeaveBehind> {
  const leaveBehind: LeaveBehind = {
    adopted_by: [],
    artifactFiles: [],
    artifactFilesOmitted: { internalFiles: 0, truncated: false, unreadable: [] },
  };

  if (run.working_path) {
    leaveBehind.worktree = run.working_path;
    leaveBehind.worktreeLive = existsSync(run.working_path);
  }
  if (run.adopted_from_run_id) leaveBehind.adopted_from = run.adopted_from_run_id;
  leaveBehind.adopted_by = (await host.deps.store.findAdoptingRuns(run.id)).map(r => r.id);

  // Branch from the isolation record that owned the working path, if any.
  if (run.codebase_id && run.working_path) {
    try {
      const envs = await host.records.isolation.listByCodebase(run.codebase_id);
      const env = envs.find(e => e.working_path === run.working_path);
      if (env) leaveBehind.branch = env.branch_name;
    } catch (error) {
      getLog().debug({ err: error as Error }, 'cli.workflow_get_branch_lookup_failed');
    }
  }

  // Artifact file list — operator-facing files, capped for display.
  const artifactsDir = await resolveRunArtifactsDir(host, run);
  if (artifactsDir) {
    try {
      const listing = listArtifactFiles(artifactsDir);
      leaveBehind.artifactFiles = listing.files;
      leaveBehind.artifactFilesOmitted = listing.omitted;
    } catch (error) {
      getLog().debug({ err: error as Error }, 'cli.workflow_get_artifact_walk_failed');
    }
  }
  return leaveBehind;
}

/**
 * The operator-facing files under `dir`, relative and capped for display (#2747).
 *
 * The engine writes its own bookkeeping under `RUN_ARTIFACTS_ENGINE_SUBDIR` —
 * one typed-artifact listing per node invocation, node-output spills — which on
 * a pack run outnumbers the reports a person reads and used to consume the whole
 * cap. Those files are counted rather than listed (#3450); their content is
 * already reachable through the engine's own `nodes/` sidecars.
 *
 * The walk stays exhaustive so the counts are true: it is the same tree the
 * console's artifacts route already walks in full on every run page. Each
 * directory yields its own files before its subdirectories, sorted, so the cap
 * and the human preview fall on nested content rather than on whichever entries
 * `readdir` happened to return first — a run's reports sit at the top level.
 */
export function listArtifactFiles(dir: string, maxFiles = 200): ArtifactListing {
  const files: string[] = [];
  const omitted: ArtifactOmissions = { internalFiles: 0, truncated: false, unreadable: [] };
  const walk = (current: string, prefix: string, internal: boolean): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch (error) {
      // A directory that is simply gone dropped nothing an operator could open.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') omitted.unreadable.push(prefix);
      return;
    }
    // Order only matters where entries reach the list; inside the engine's child
    // they are counted, and a pack run leaves hundreds of them there.
    if (!internal) entries.sort((left, right) => left.name.localeCompare(right.name));
    const relative = (entry: Dirent): string => (prefix ? `${prefix}/${entry.name}` : entry.name);
    const isEngineOwned = (entry: Dirent): boolean =>
      internal || archonPaths.isRunArtifactsEngineEntry(prefix, entry.name);
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      if (isEngineOwned(entry)) omitted.internalFiles++;
      else if (files.length >= maxFiles) omitted.truncated = true;
      else files.push(relative(entry));
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      walk(join(current, entry.name), relative(entry), isEngineOwned(entry));
    }
  };
  walk(dir, '', false);
  return { files, omitted };
}

interface ArtifactListing {
  files: string[];
  omitted: ArtifactOmissions;
}

/**
 * Pull the dropped-key warnings out of a run's event log (#2213).
 *
 * The engine records them once at run start as `workflow_parse_warnings`,
 * whatever surface started the run — so this is the read path for a run that
 * had no conversation to post into (CLI, REST) or whose chat delivery failed.
 */
export function readParseWarningEvents(events: readonly WorkflowEventRow[]): string[] {
  const out: string[] = [];
  for (const event of events) {
    if (event.event_type !== 'workflow_parse_warnings') continue;
    const raw: unknown = (event.data as Record<string, unknown> | null)?.warnings;
    if (Array.isArray(raw)) out.push(...raw.filter((w): w is string => typeof w === 'string'));
  }
  return out;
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

/** The text view of `workflow get`, in its fixed line order. */
export function printRunDetail(
  run: WorkflowRun,
  detail: {
    transcriptPath: string | null;
    terminalRecord: TerminalRecord;
    leaveBehind: LeaveBehind | undefined;
    events: WorkflowEventRow[];
    verbose: boolean | undefined;
    requestedBy?: RequestedBy;
    throughput?: RunThroughput;
    usage: RunUsageReport;
    /** What a usage-limit wait waits for (`readRunLimit`); absent for any other run. */
    limit?: LimitFailure;
    /** The resource a run ready to continue waits for (`readCapacityWaitNow`). */
    capacityWait?: CapacityWait;
    /** The unfinished sub-runs of a run paused on them; none for any other run. */
    subRuns: readonly UnfinishedSubRun[];
    /** Facts for a running sub-run whose process went quiet on another host (`waitedOnElsewhere`). */
    elsewhere?: ElsewhereFacts | null;
    /** True when a paused parent's sub-runs have all ended and its own owner is unreachable. */
    blockedParentOwnerLost?: boolean;
  }
): void {
  const { transcriptPath, terminalRecord, leaveBehind, events, verbose } = detail;
  console.log(`  ID:     ${run.id}`);
  console.log(`  Name:   ${run.workflow_name}`);
  printRequestedBy(detail.requestedBy);
  console.log(`  Path:   ${run.working_path ?? '(none)'}`);
  console.log(`  Start:  ${describeCheckoutBaseline(run.checkout_baseline)}`);
  printDefinitions(run);
  console.log(`  Transcript: ${transcriptPath ?? '(unavailable)'}`);
  console.log(`  Status: ${runStatusText(run)}`);
  const outcome = displayedRunOutcome(run);
  if (outcome !== null) console.log(`  Authored outcome: ${outcome}`);
  printRefusedStart(run);
  printReason(terminalRecord);
  console.log(runTimeLine(run));
  for (const line of formatUsageReport(detail.usage)) console.log(line);
  printRunThroughput(detail.throughput);
  printRunPauseLines(run, detail);
  printNotices(readWorkflowNotices(events));
  // Only a failed run's stop reason describes how it ended. A run can leave 'failed'
  // with the key still set (cancelWorkflowRun abandons a failed run without touching
  // metadata), and the console's runStatusLabel applies the same rule.
  const stopped = run.status === 'failed' ? describeRunStopReason(run.metadata) : null;
  if (stopped) {
    console.log(`  Stopped: ${stopped}`);
  }
  const runError = typeof run.metadata.error === 'string' ? run.metadata.error : undefined;
  if (runError) {
    console.log(`  Error:  ${runError}`);
  }
  printFailedNodeError(terminalRecord, runError);
  printTerminalRecord(terminalRecord);
  if (leaveBehind) printLeaveBehind(leaveBehind);
  if (verbose) {
    const parseWarnings = readParseWarningEvents(events);
    if (parseWarnings.length > 0) {
      console.log(`  Ignored keys (${String(parseWarnings.length)}):`);
      for (const w of parseWarnings) console.log(`    - ${w}`);
    }
    printVerboseNodes(events);
    printLoopRounds(run, events);
  }
}

/** Why a run that failed, or completed with a failed outcome, ended that way. */
function printReason(terminalRecord: TerminalRecord | null): void {
  for (const reason of terminalReason(terminalRecord)) console.log(`  Reason: ${reason}`);
}

/**
 * The whole error of the node the reason is taken from, where the reason shortened it and the
 * run's own error does not hold it, such as on a run an older version recorded.
 */
function printFailedNodeError(terminalRecord: TerminalRecord, runError = ''): void {
  if (terminalRecord?.status !== 'failed') return;
  const failed = firstFailedNodeState(terminalRecord);
  if (failed?.error === undefined || runError.includes(failed.error)) return;
  if (shortError(failed.error, terminalRecord.run_id) === failed.error) return;
  console.log(`  Error of node '${failed.node_id}': ${failed.error}`);
}

/**
 * What a paused or running run needs and how to answer it, then the CLI's own facts beside
 * it: an event or time wait, an answered attention wait, and a failed run's scheduled
 * resume. A run ready to continue while other runs keep it out of its resource is past its wait,
 * so the resource is all it waits for.
 */
function printRunPauseLines(
  run: WorkflowRun,
  {
    limit,
    capacityWait,
    subRuns,
    elsewhere,
    blockedParentOwnerLost,
  }: Parameters<typeof printRunDetail>[1]
): void {
  if (capacityWait) {
    for (const line of capacityWaitLines(capacityWait)) console.log(`  ${line}`);
    return;
  }
  const lines = inspectAttentionLines(run, limit, subRuns, elsewhere, blockedParentOwnerLost);
  for (const line of lines) console.log(`  ${line}`);
  // Any wait beside an operator pause is history.
  if (operatorPause(run)?.state === 'paused') return;
  printWaitLines(run);
  const scheduledResume = run.metadata.scheduled_resume;
  if (
    run.status === 'failed' &&
    isScheduledWorkflowResume(scheduledResume) &&
    scheduledResume.triggeredAt === undefined
  ) {
    console.log(
      `  Resume: scheduled for ${scheduledResume.resumeAt} (attempt ${String(scheduledResume.attempt)}/${String(scheduledResume.maxAttempts)})`
    );
  }
}

/** The waits the shared attention lines do not describe: event, time, and an attention wait's occurrence or answer. */
function printWaitLines(run: WorkflowRun): void {
  // The wait of a run asked to stop is withdrawn.
  if (runStopRequest(run) !== undefined) return;
  const waitMeta = run.metadata.wait;
  if (run.status !== 'paused' || !isWorkflowWaitContext(waitMeta)) return;
  switch (waitMeta.kind) {
    case 'attention': {
      const attention = runAttention(run);
      console.log(
        attention?.kind === 'attention'
          ? `  Occurrence: ${attention.occurrence}`
          : `  Wait:   answered via ${String(waitMeta.answeredVia)} at ${String(waitMeta.answeredAt)}; awaiting continuation`
      );
      return;
    }
    case 'quota':
      return;
    case 'event':
      printEventWaitLine(run);
      return;
    case 'time':
      console.log(`  Wait:   until ${waitMeta.resumeAt}`);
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

function printTerminalArtifacts(artifacts: NonNullable<TerminalRecord>['artifacts']): void {
  const files = artifacts.files.filter(
    file => !archonPaths.isRunArtifactsEngineEntry('', file.path.split('/')[0])
  );
  const internalFiles = artifacts.files.length - files.length;
  console.log(`    Artifacts observed: ${String(artifacts.files.length)}`);
  for (const file of files.slice(0, ARTIFACT_PREVIEW_LIMIT)) console.log(`      - ${file.path}`);
  if (internalFiles > 0) {
    console.log(`    Engine-internal artifact files (not listed): ${String(internalFiles)}`);
  }
  if (files.length > ARTIFACT_PREVIEW_LIMIT) {
    console.log('    Artifact list truncated at the display cap');
  }
  for (const limitation of artifacts.limitations) {
    console.log(
      `    Inventory limitation: ${limitation.kind}${limitation.code ? ` ${limitation.code}` : ''} (${limitation.path})`
    );
  }
}

function printTerminalRecord(terminalRecord: TerminalRecord): void {
  if (terminalRecord) {
    console.log('  Terminal record:');
    if (terminalRecord.first_failed_node) {
      console.log(`    First failed node: ${terminalRecord.first_failed_node}`);
    }
    terminalFanOutLines(terminalRecord.nodes).forEach(line => console.log(line));
    console.log(`    Selected return: ${terminalRecord.returns.availability}`);
    printTerminalArtifacts(terminalRecord.artifacts);
  } else {
    console.log('  Terminal record: (unavailable)');
  }
}

function printLeaveBehind(leaveBehind: LeaveBehind): void {
  console.log('  Leave-behind:');
  if (leaveBehind.branch) console.log(`    Branch: ${leaveBehind.branch}`);
  if (leaveBehind.worktree) {
    console.log(
      `    Worktree: ${leaveBehind.worktree} (${leaveBehind.worktreeLive ? 'live' : 'gone'})`
    );
  }
  if (leaveBehind.adopted_from) console.log(`    Adopted from: ${leaveBehind.adopted_from}`);
  for (const a of leaveBehind.adopted_by) console.log(`    Adopted by: ${a}`);
  printLeaveBehindArtifacts(leaveBehind);
}

function printLeaveBehindArtifacts(leaveBehind: LeaveBehind): void {
  if (leaveBehind.artifactFiles.length > 0) {
    console.log(
      `    Artifacts (${String(leaveBehind.artifactFiles.length)} files under $ARTIFACTS_DIR):`
    );
    for (const f of leaveBehind.artifactFiles.slice(0, ARTIFACT_PREVIEW_LIMIT))
      console.log(`      - ${f}`);
    if (leaveBehind.artifactFiles.length > ARTIFACT_PREVIEW_LIMIT) console.log('      …');
  }
  const omitted = leaveBehind.artifactFilesOmitted;
  if (omitted.internalFiles > 0) {
    console.log(
      `    Engine-internal artifact files (not listed): ${String(omitted.internalFiles)}`
    );
  }
  if (omitted.truncated) console.log('    Artifact list truncated at the display cap');
  for (const path of omitted.unreadable) {
    console.log(`    Unreadable artifact directory: ${path === '' ? '$ARTIFACTS_DIR' : path}`);
  }
}
