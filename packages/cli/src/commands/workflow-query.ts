import type { CliReaders } from '../utils/command-host';
import {
  attentionQueueSource,
  projectRefForCodebase,
} from '@archon/core/operations/attention-queue';
import { readItem, readItemOfRun } from '@archon/workflows/item-read';
import { itemReadLines } from './workflow-item-text';
import { attentionItemLines } from './workflow-attention-text';
import { followOwner, ownerLostText } from './workflow-follow-owner';
import { refusedStartItems } from '@archon/workflows/queue-items-without-run';
import { drainedHosts } from '@archon/core/workflows/trigger-host';
import {
  describeHold,
  describeHolds,
  describeHoldScope,
  withdrawHoldCommand,
} from '@archon/workflows/schemas/hold';
import { readHeldStarts } from '@archon/core/workflows/live-runs';
import { heldStartLine } from './workflow-held-starts';
import { waitForRunAttention } from '@archon/core/services/run-attention-watch';
import { latestWorkflowNotices } from '@archon/workflows/workflow-notice';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { TERMINAL_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import { writeJsonLine, writeStderr } from '../utils/stdout';
import { COMMAND_EXITS, type CommandExit, type PlainExit } from '../utils/exit-codes';
import { refused } from '../utils/print-refusal';
import { NODE_STATE_EVENT_TYPES } from '@archon/workflows/store';
import {
  getLog,
  readNoStepRan,
  resolveRunTranscriptPath,
  RunIdRefusedError,
} from './workflow-shared';
import { missingStartField } from '@archon/core/workflows/start-state';
import { readWaitingStart } from '@archon/core/workflows/waiting-start-read';
import { waitingStartLines } from './queued-start-text';
import {
  awaitAdmission,
  missingRunLines,
  missingRunRefusal,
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
  printStatusText,
  readActiveRuns,
  resolveStatusCodebase,
  writeStatusJson,
  type ActiveRuns,
} from './workflow-status';
import { findRunsCodebase } from './workflow-item-runs';

/** Show active workflow runs for the current project, or every project with `--all`. */
export async function workflowStatusCommand(
  host: CliReaders,
  cwd: string,
  opts: {
    json?: boolean;
    verbose?: boolean;
    all?: boolean;
    lost?: boolean;
  } = {}
): Promise<void> {
  const codebase = await resolveStatusCodebase(host, cwd, opts.all);
  let active: ActiveRuns;
  let notices: Awaited<ReturnType<typeof latestWorkflowNotices>>;
  try {
    active = await readActiveRuns(host, codebase?.id, opts.lost === true);
    // What each live run last said it is doing, so one read answers "what is running".
    notices = await latestWorkflowNotices(
      host.deps.store,
      active.entries.map(({ row }) => row.id)
    );
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, cwd }, 'cli.workflow_status_failed');
    throw new Error(`Failed to list workflow runs: ${err.message}`);
  }

  const held = await readHeldStarts(host, codebase?.id);
  // A pending run that could not be read may be a start the hold keeps, so it is named too.
  active.list.degraded.push(...held.degraded);
  if (opts.json) {
    await writeStatusJson(host, active, notices, held, opts);
    return;
  }

  const { holds, heldStarts } = held;
  if (!opts.all && !codebase) {
    console.log('(not a registered project — showing all runs)');
  }

  if (holds.holds.length > 0) {
    console.log(
      `Holds: ${describeHolds(holds.holds)}. Running runs continue; see archon hold list, withdraw with ${holds.holds.map(withdrawHoldCommand).join(' or ')}.`
    );
    for (const allow of holds.allows) {
      console.log(
        `Allowed: ${describeHoldScope(allow.target)} through ${describeHold(allow.excepts)}`
      );
    }
    console.log(`\nHeld starts (${String(heldStarts.length)}):`);
    if (heldStarts.length === 0) console.log('  none');
    for (const start of heldStarts) console.log(heldStartLine(start));
  }

  await printStatusText(host, active, notices, opts);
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
 * `runId` may be a short id, the start of a run's id (see readRunTarget).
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
  await writeWaitOutcome(host, runId, resolvedId, result, json);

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
    await announceWaitStart(host, target, json);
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
    const lines = waitingStartLines(await readWaitingStart(host.deps.store, target));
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

/** Why a run has no transcript content to print: no step ran, or the file is missing. */
async function noTranscriptText(
  host: CliReaders,
  run: WorkflowRun,
  transcriptPath: string,
  follow: boolean
): Promise<string> {
  const events = await host.deps.store.listEventsForRuns([run.id], NODE_STATE_EVENT_TYPES);
  const noStepRan = await readNoStepRan(run, events.get(run.id) ?? [], transcriptPath);
  if (noStepRan === undefined) return transcriptUnavailableMessage(run, transcriptPath, follow);
  const { error, startLog } = noStepRan;
  return [
    `Run ${run.id} failed before its first step. No step ran, so it has no transcript.`,
    ...(error === undefined ? [] : [`  Error:  ${error}`]),
    ...(startLog === undefined ? [] : [`  Start log: ${startLog}`]),
  ].join('\n');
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
        await writeStderr(`${await noTranscriptText(host, run, transcriptPath, false)}\n`);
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
      await writeStderr(`${await noTranscriptText(host, run, transcriptPath, true)}\n`);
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

/**
 * `workflow runs --item <key>` and `--item-of <run-id>`: the item reads beside the list, which is
 * the `runList` operation.
 */
export async function workflowRunsCommand(
  host: CliReaders,
  cwd: string,
  opts: { json?: boolean } & ({ item: string } | { itemOf: string })
): Promise<PlainExit> {
  return 'item' in opts
    ? await readItemCommand(host, cwd, opts.item, opts.json)
    : await readItemOfRunCommand(host, opts.itemOf, opts.json);
}

/** `workflow runs --item`: one item's runs, open questions and answers (`readItem`), oldest first. */
async function readItemCommand(
  host: CliReaders,
  cwd: string,
  item: string,
  json?: boolean
): Promise<PlainExit> {
  const codebase = await findRunsCodebase(host, cwd);
  if (codebase instanceof Error) throw codebase;
  if (!codebase) throw new Error('--item reads an item in one registered project.');
  const project = projectRefForCodebase(codebase);
  const read = await readItem(
    attentionQueueSource(host.deps.store, host.records.isolation),
    project.key,
    item
  );
  if (read === null) {
    // Nothing has written the item; a start refused before it was accepted may have been for it.
    const refusedStarts = (await refusedStartItems(host.deps.store, item)).filter(
      start => start.project?.codebaseId === codebase.id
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
  if (json) {
    await writeJsonLine(read);
    return 0;
  }
  const served = await drainedHosts(host.deps.store);
  console.log(`\n${itemReadLines(read, served).join('\n')}\n`);
  return 0;
}

/**
 * `workflow runs --item-of`: the item a run belongs to (`readItemOfRun`), the host command behind the
 * `archon:script` `item()` export. A run with no item is refused as `no_item`, like an unknown
 * run.
 */
async function readItemOfRunCommand(
  host: CliReaders,
  runId: string,
  json?: boolean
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
  if (json) {
    await writeJsonLine(read);
    return 0;
  }
  const served = await drainedHosts(host.deps.store);
  console.log(`\n${itemReadLines(read, served).join('\n')}\n`);
  return 0;
}
