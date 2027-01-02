/**
 * What `archon workflow run` does after the `runStart` operation recorded and drained its
 * start: follow the run's transcript to its end and exit with its result. Following changes
 * neither the start nor its run (a refusal it printed is recorded as told, `recordAnswerOwed`):
 * Ctrl-C stops the follow and leaves the start queued, or its run running or paused, and says how
 * to end it. The one exception is a start that waits for the run it was made from, which the
 * follow ends (`callerWait`).
 *
 * A run paused on a time, event or usage-limit wait continues by a wake pass. A laptop may have
 * no wake job, so once the store lists the run as due the follower starts a pass of `archon
 * workflow wake` detached, and another each time the engine lets a refused one be tried again:
 * the pass's claims make it safe beside a server or a wake job, and the run it continues is not
 * this process's, so Ctrl-C still leaves it running. A usage-limit wait is also announced, since
 * an operator can end it sooner by switching the credential, and so is the resource other runs keep
 * a refused run out of, holding it or going first, since the run then looks stuck.
 */
import { join } from 'node:path';
import { getArchonHome } from '@archon/paths';
import { tellOperator } from '@archon/paths/operator-warning';
import { archonCliInvocation } from '@archon/paths/cli-command';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { refusedStartOf } from '@archon/core/workflows/refused-drain-start';
import type { RunStarted } from '@archon/core/operations/run-start-operation';
import { endedStartText, startStateOf, type StartState } from '@archon/core/workflows/start-state';
import { refusedStartReportLines } from '@archon/workflows/attention-text';
import { rowQueuedAttention } from '@archon/workflows/given-up-attention';
import { failedBeforeFirstStep } from '@archon/workflows/run-failure-reason';
import { runNeedLines } from '@archon/workflows/run-needs-text';
import type { ItemStart } from '@archon/workflows/schemas/item-role';
import { runAttention } from '@archon/workflows/schemas/run-attention';
import {
  cancelledByNodeLabel,
  readCancelledByNode,
} from '@archon/workflows/schemas/run-terminal-reason';
import { preparationRetryText } from '@archon/workflows/schemas/preparation-retry';
import { readContinuationRetryAt } from '@archon/workflows/schemas/continuation-retry';
import { readCapacityWait } from '@archon/workflows/schemas/run-metadata';
import { runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import { pausedUsageLimitWait, workflowWaitDue } from '@archon/workflows/schemas/run-wait';
import {
  TERMINAL_WORKFLOW_STATUSES,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { OPERATOR_START_BINDING_ID } from '@archon/workflows/schemas/resource-start';
import { inspectStartCommand, withdrawCommand } from '@archon/workflows/start-commands';
import { detachedChildEnv } from '../utils/detached-run-control';
import { followWakeEnv } from '../utils/follow-wake';
import { startTriggerExecutor } from '../utils/run-job-escape';
import { writeStderr } from '../utils/stdout';
import { readCapacityWaitNow } from '@archon/workflows/capacity-wait';
import { NODE_STATE_EVENT_TYPES } from '@archon/workflows/store';
import { callerWait, type CallerWait } from './caller-wait';
import { capacityWaitLines } from './capacity-wait-text';
import { followOwner, ownerLostText } from './workflow-follow-owner';
import { followRunTranscript } from './workflow-query';
import { wayOnLines } from './workflow-inspect';
import { readRunWayOn, runNeeds, waitedRunNeedsText } from './workflow-run-needs';
import { printRefusedStart } from './workflow-run-output';
import { getLog, recordedRunError, resolveRunTranscriptPath } from './workflow-shared';
import {
  drainTranscript,
  finishTranscriptDecode,
  TRANSCRIPT_POLL_INTERVAL_MS,
  transcriptOutput,
  type TranscriptReadState,
} from './workflow-transcript';
import {
  listedAsDue,
  pendingDurableWait,
  WAIT_CONTINUATION_POLL_MS,
} from './workflow-wait-continuation';
import { OPERATION_EXITS, type OperationExit, type PlainExit } from '../utils/exit-codes';

type Follow = WorkflowHost;

function pause(signal: AbortSignal): Promise<void> {
  return new Promise(resolvePause => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolvePause();
    };
    const timer = setTimeout(done, TRANSCRIPT_POLL_INTERVAL_MS);
    signal.addEventListener('abort', done);
  });
}

/**
 * Says, as each poll reads the start, that a drain sent it back from the queue: it keeps its id
 * and waits longer. On stderr: stdout carries the transcript.
 */
function sayReturns(queued: boolean): (state: StartState) => void {
  let wasQueued = queued;
  return state => {
    if (wasQueued && state.status === 'pending')
      console.error(
        'The start was sent back from the queue to be prepared again; still following it.'
      );
    wasQueued = state.status === 'queued';
  };
}

/**
 * Says, once for each reason, that a fault stopped the start's preparation while this command
 * follows it: a drain tries it again, so the follow goes on. On stderr, as `sayReturns`.
 */
function sayProblems(): (state: StartState) => void {
  let said: string | null = null;
  return state => {
    if (state.status !== 'pending' || state.problem === null || state.problem === said) return;
    said = state.problem;
    const again =
      state.retry === null
        ? 'still following it until a drain of its host prepares it again'
        : `it is ${preparationRetryText(state.retry)}, and this command still follows it`;
    console.error(`The start did not begin; ${again}. The cause: ${state.problem}`);
  };
}

/**
 * Wait until a start is admitted or ends: it waits for a drain of its host to prepare it, then
 * for a slot, and a drain can send it back from the queue to be prepared again.
 * Each poll reads its receipt. When `signal` stops the wait, where the start last stood; when
 * `ownWait` ended it, the refusal. An operator's start has the one binding,
 * `OPERATOR_START_BINDING_ID`.
 */
async function awaitStart(
  host: Follow,
  start: RunStarted,
  ownWait: CallerWait,
  signal: AbortSignal
): Promise<StartState | { status: 'waits_for_caller'; refusal: string }> {
  const say = sayReturns(start.status === 'queued');
  const sayProblem = sayProblems();
  for (;;) {
    const receipt = await host.deps.store.getStartReceipt(start.receiptId);
    const state = startStateOf(receipt, OPERATOR_START_BINDING_ID);
    if (state.status !== 'queued' && state.status !== 'pending') return state;
    say(state);
    sayProblem(state);
    const refusal =
      state.status === 'queued' ? await ownWait.endQueued(state.requestId) : undefined;
    if (refusal !== undefined) return { status: 'waits_for_caller', refusal };
    if (!signal.aborted) await pause(signal);
    if (signal.aborted) return state;
  }
}

/**
 * Say what a run paused on a usage limit waits for, as `workflow get` does, and that this command
 * wakes it. On stderr: stdout carries the transcript.
 */
async function printUsageLimitPause(host: Follow, run: WorkflowRun): Promise<void> {
  // An event row that cannot be read does not end the follow: without a wake job, the follow is
  // what wakes the run. The lines then name no credential and offer no switch.
  const needs = await runNeeds(host, run);
  console.error('Workflow paused.');
  for (const line of runNeedLines(CLI_WORKFLOW_SURFACE, run, needs, { subRuns: 'when_quiet' }))
    console.error(`  ${line}`);
  console.error(
    '  This command wakes the run when it comes due; Ctrl-C stops following and leaves the run paused.'
  );
}

/**
 * Says, once per capacity wait, which resource a refused run waits for and which runs keep it out,
 * as `workflow get` does. The store is read once per refusal, not at every poll, so a read that failed or found room
 * is tried again after the next one. The engine records the retry time last, so a refusal without
 * one is not complete yet. On stderr: stdout carries the transcript.
 */
function sayCapacityWaits(host: Follow): (run: WorkflowRun) => Promise<void> {
  let announced: string | undefined;
  let lastRead: string | undefined;
  return async run => {
    const since = readCapacityWait(run.metadata)?.since;
    const retryAt = readContinuationRetryAt(run.metadata);
    if (since === undefined || retryAt === undefined || since === announced) return;
    const refusal = `${since} ${retryAt}`;
    if (refusal === lastRead) return;
    lastRead = refusal;
    const wait = await readCapacityWaitNow(host.deps.store, run);
    if (!wait) return;
    announced = since;
    for (const line of capacityWaitLines(wait)) console.error(line);
  };
}

/**
 * Whether `run`, as last read, ends the follow: it ended, or it waits for an operator, as one
 * does that the hosts stopped resuming. Any other run paused on a time, event or usage-limit wait, or on its child runs, goes on by itself: while
 * the store lists it as due, one detached wake pass is started per attempt. The engine records a
 * retry time on a run whose pass it refused, so a new time is a new attempt. A usage-limit wait
 * that a switch of credential default released before its reset is attempted then, and again at
 * the reset, in case the early pass recorded nothing. A usage-limit wait is announced when first
 * seen, once per wait, and so is a resource it waits for (`sayCapacityWaits`). A paused run
 * asked to stop has not ended either: its executor records that.
 */
function settlesFollow(host: Follow, cwd: string): (run: WorkflowRun) => Promise<boolean> {
  const announced = new Set<string>();
  const woken = new Set<string>();
  const sayCapacityWait = sayCapacityWaits(host);
  let nextDueReadAt = 0;
  /** `listedAsDue`, read far less often than the transcript is polled. */
  const listed = async (run: WorkflowRun): Promise<boolean> => {
    if (Date.now() < nextDueReadAt) return false;
    nextDueReadAt = Date.now() + WAIT_CONTINUATION_POLL_MS;
    return await listedAsDue(host, run);
  };
  return async run => {
    if (TERMINAL_WORKFLOW_STATUSES.includes(run.status)) return true;
    if (run.status !== 'paused' || runStopRequest(run) !== undefined) return false;
    // Only whether it needs someone is read here, never the advice, so no parent is read.
    if (rowQueuedAttention(run, undefined)?.kind === 'unreadable') return true;
    const wait = pendingDurableWait(run);
    if (wait === undefined) return runAttention(run)?.kind !== 'blocked_on_children';
    const key = `${wait.stepName}@${wait.cursor.resumeAt}#${wait.cursor.pauseId ?? ''}`;
    if (pausedUsageLimitWait(run) !== undefined && !announced.has(key)) {
      announced.add(key);
      await printUsageLimitPause(host, run);
    }
    await sayCapacityWait(run);
    const due = workflowWaitDue(wait.context, Date.now());
    // Before its time only a usage-limit wait can be due, so no other reads the list.
    if (!due && pausedUsageLimitWait(run) === undefined) return false;
    const retryAt = readContinuationRetryAt(run.metadata) ?? '';
    const attempt = `${key} ${due ? 'due' : 'released'} ${retryAt}`;
    if (woken.has(attempt) || !(await listed(run))) return false;
    woken.add(attempt);
    await startTriggerExecutor(
      {
        command: { kind: 'wake' },
        cwd,
        env: { ...detachedChildEnv(false), ...followWakeEnv },
        log: join(getArchonHome(), 'logs', `follow-wake-${run.id}.log`),
      },
      archonCliInvocation()
    );
    return false;
  };
}

/**
 * Read a fact of failed run `run` for the follow's last lines; undefined, and said, when it cannot
 * be read, since the lines that were read must still be printed.
 */
async function endFact<T>(
  run: WorkflowRun,
  what: string,
  read: () => Promise<T>
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    getLog().warn({ err: error as Error, runId: run.id, what }, 'cli.workflow_follow_end_failed');
    tellOperator(`Could not read ${what} of run ${run.id}: ${(error as Error).message}`);
    return undefined;
  }
}

/**
 * The last lines of a follow whose run failed: where to inspect it, and when no step ran, so that
 * the transcript says nothing of it, the recorded error and the ways on, as `workflow get` does.
 */
async function failedEndLines(host: Follow, run: WorkflowRun, inspect: string): Promise<string[]> {
  const { store } = host.deps;
  const events = await endFact(run, 'the steps', () =>
    store.listEventsForRuns([run.id], NODE_STATE_EVENT_TYPES)
  );
  if (!events || !failedBeforeFirstStep(run, events.get(run.id) ?? [])) return [inspect];
  const error = recordedRunError(run);
  const read = await endFact(run, 'how the work goes on', () => readRunWayOn(store, run));
  return [...(error === undefined ? [] : [error]), inspect, ...wayOnLines(run.id, read?.wayOn)];
}

/**
 * What a follow prints of the run it ended on, and its exit code: its result, or the wait it is
 * on. A run its own `cancel:` node ended stopped on purpose, so it exits 0 as the engine's result
 * counts it. A run that failed before its first step says why (`failedEndLines`).
 */
async function endOf(
  host: Follow,
  run: WorkflowRun
): Promise<{ line: string | undefined; code: PlainExit }> {
  if (run.status === 'completed') return { line: undefined, code: 0 };
  const byNode = run.status === 'cancelled' ? readCancelledByNode(run.metadata) : undefined;
  if (byNode !== undefined) return { line: cancelledByNodeLabel(byNode), code: 0 };
  if (TERMINAL_WORKFLOW_STATUSES.includes(run.status)) {
    const inspect = `Workflow run ${run.id} ${run.status}. Inspect it: archon workflow get ${run.id}`;
    const lines = run.status === 'failed' ? await failedEndLines(host, run, inspect) : [inspect];
    return { line: lines.join('\n'), code: 1 };
  }
  return {
    line:
      (await waitedRunNeedsText(host, run.id, run)) ?? `Workflow run ${run.id} is ${run.status}.`,
    code: 0,
  };
}

/**
 * What a follow Ctrl-C stopped leaves behind, as `run` was last read, and what to do about it. A
 * paused run mostly has no process for `workflow cancel` to ask, so it is abandoned. Abandon
 * refuses one a server or foreground process still executes, and names what ends it, so the line
 * does not promise that it works.
 */
function printStoppedFollowing(run: WorkflowRun): void {
  let left: string;
  if (runStopRequest(run) !== undefined)
    left = `is stopping. Inspect it: archon workflow get ${run.id}`;
  else if (run.status === 'paused')
    left = `stays paused. Abandon it, or learn what ends it instead, with: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id)}`;
  else
    left = `keeps running. Cancel it with: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'cancel', run.id)}`;
  console.error(`Stopped following; run ${run.id} ${left}`);
}

/**
 * Print why Archon did not run the followed start, and give the refusal's exit: a script can then
 * tell it from a run that started and failed, which exits 1.
 */
function endWithoutRun(text: string): OperationExit<'runStart'> {
  console.error(`Error: ${text}`);
  return OPERATION_EXITS.runStart.refused.code;
}

type UnpreparedItemStart = Extract<ItemStart, { phase: 'unprepared' }>;

/**
 * How long a follow waits for the starts a failure caused to be prepared. The process that fails
 * the run drains them right after, mostly within a second; one that an install hold or another
 * host keeps waiting must not keep the command open.
 */
const CAUSED_STARTS_WAIT_MS = 10_000;

/**
 * Wait until no start that the failure of `run` caused is still to be prepared, so that one
 * refused at its limit or in preparation can be printed, and return those still unprepared.
 */
async function awaitCausedStarts(
  host: Follow,
  run: WorkflowRun,
  signal: AbortSignal
): Promise<UnpreparedItemStart[]> {
  if (run.status !== 'failed' || run.item_id === null) return [];
  const until = Date.now() + CAUSED_STARTS_WAIT_MS;
  for (;;) {
    const unprepared = (await host.deps.store.listItemStarts(run.item_id)).filter(
      (start): start is UnpreparedItemStart =>
        start.phase === 'unprepared' &&
        start.cause?.kind === 'run_failed' &&
        start.cause.runId === run.id
    );
    if (unprepared.length === 0 || signal.aborted || Date.now() >= until) return unprepared;
    await pause(signal);
  }
}

/** Print the next stages that the end of `run` could not start, and how to start them. */
async function printNextStages(host: Follow, run: WorkflowRun, signal: AbortSignal): Promise<void> {
  let waiting: UnpreparedItemStart[] = [];
  try {
    waiting = await awaitCausedStarts(host, run, signal);
  } catch (error) {
    getLog().warn({ err: error as Error, runId: run.id }, 'cli.workflow_caused_starts_failed');
    tellOperator(
      `Could not read whether a start that the failure of run ${run.id} caused still waits to be prepared: ${(error as Error).message}`
    );
  }
  await printRefusedStart(host, run);
  for (const start of waiting)
    console.error(
      `The start of ${start.workflow ?? 'a workflow'} that this failure caused is not prepared yet, so it may still be refused. Inspect it: ${inspectStartCommand(start)}`
    );
}

/**
 * Follow run `runId`'s transcript until it ends, waits for an operator or loses the process that
 * executes it, `ownWait` ends it before its claim, or `signal` stops it.
 */
async function followRun(
  host: Follow,
  runId: string,
  cwd: string,
  ownWait: CallerWait,
  signal: AbortSignal
): Promise<OperationExit<'runStart'>> {
  const started = await host.deps.store.getWorkflowRun(runId);
  const transcriptPath = started && (await resolveRunTranscriptPath(host, started));
  if (!transcriptPath) {
    await writeStderr(`Transcript path is unavailable for workflow run ${runId}.\n`);
    return 1;
  }
  const state: TranscriptReadState = {
    offset: 0,
    decoder: new TextDecoder(),
    output: transcriptOutput('text'),
  };
  const settles = settlesFollow(host, cwd);
  const lostOwner = followOwner(host);
  let lost: WorkflowRun | undefined;
  let refusal: string | undefined;
  const run = await followRunTranscript(
    host,
    runId,
    transcriptPath,
    state,
    async read => {
      refusal = await ownWait.endAdmitted(read);
      if (refusal !== undefined) return true;
      if (await settles(read)) return true;
      lost = await lostOwner(read);
      return lost !== undefined;
    },
    signal
  );
  await drainTranscript(transcriptPath, state);
  await finishTranscriptDecode(state);
  if (refusal !== undefined) return endWithoutRun(refusal);
  if (signal.aborted) {
    printStoppedFollowing(run);
    return OPERATION_EXITS.runStart.interrupted.code;
  }
  if (lost !== undefined) {
    console.error(ownerLostText(run, lost));
    return 1;
  }
  const { line, code } = await endOf(host, run);
  if (line !== undefined) console.error(line);
  await printNextStages(host, run, signal);
  return code;
}

/**
 * Follow the run a start admitted, or will admit once queued, to its end: 0 when it completed or
 * its own `cancel:` node ended it, 1 when it failed, was cancelled otherwise or lost the process
 * that executes it, 0 when it waits for an operator, which the last line says, and 130 when Ctrl-C
 * stopped the follow, which leaves the start or its run as it is. A start that ends without a run
 * gives 2, and so does one that waits for `callingRunId`, the run whose node made this call, or
 * for an ancestor of it: the follow ends that one. `onAdmitted` hears the run id once the start is
 * admitted, before its transcript.
 */
export async function followStartedRun(
  host: Follow,
  start: RunStarted,
  cwd: string,
  callingRunId: string | undefined,
  onAdmitted?: (runId: string) => Promise<void>
): Promise<OperationExit<'runStart'>> {
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  const ownWait = callerWait(host, callingRunId, controller.signal);
  process.on('SIGINT', stop);
  try {
    const state = await awaitStart(host, start, ownWait, controller.signal);
    switch (state.status) {
      case 'pending':
        console.error(
          `Stopped following; the start keeps waiting for its host. Inspect it: ${inspectStartCommand(start)}, or withdraw it with: ${withdrawCommand(start)}`
        );
        return OPERATION_EXITS.runStart.interrupted.code;
      case 'queued':
        console.error(
          `Stopped following; start ${state.requestId} is still queued. Withdraw it with: ${withdrawCommand({ startId: state.requestId })}`
        );
        return OPERATION_EXITS.runStart.interrupted.code;
      case 'admitted':
        await onAdmitted?.(state.runId);
        return await followRun(host, state.runId, cwd, ownWait, controller.signal);
      case 'waits_for_caller':
        return endWithoutRun(state.refusal);
      case 'refused': {
        // A refusal is final, so the receipt still holds the one this state read.
        const receipt = await host.deps.store.getStartReceipt(start.receiptId);
        const refused = refusedStartOf(receipt, OPERATOR_START_BINDING_ID);
        if (refused === undefined) return endWithoutRun(endedStartText(state));
        const code = endWithoutRun(refusedStartReportLines(refused).join('\n  '));
        // The operation answered that the start waits; this is the outcome it still owed, with
        // the reason and the way on that attention would give.
        await host.deps.store.recordAnswerOwed(start.receiptId, false);
        return code;
      }
      default:
        return endWithoutRun(endedStartText(state));
    }
  } finally {
    process.off('SIGINT', stop);
  }
}
