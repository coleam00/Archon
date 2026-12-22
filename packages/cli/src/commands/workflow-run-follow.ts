/**
 * What `archon workflow run` does after the `runStart` operation recorded and drained its
 * start: follow the run's transcript to its end and exit with its result. Following only reads:
 * Ctrl-C stops the follow and leaves the run running, and `workflow cancel` cancels it.
 *
 * A run paused on a time or event wait continues by a wake pass. A laptop may have no wake job,
 * so at the wait's deadline the follower starts one pass of `archon workflow wake` detached:
 * the pass's claims make it safe beside a server or a wake job, and the run it continues is not
 * this process's, so Ctrl-C still leaves it running.
 */
import { join } from 'node:path';
import { getArchonHome } from '@archon/paths';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { RunStarted } from '@archon/core/operations/run-start-operation';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import { runAttention } from '@archon/workflows/schemas/run-attention';
import {
  cancelledByNodeLabel,
  preflightRefusalText,
  readCancelledByNode,
} from '@archon/workflows/schemas/run-terminal-reason';
import {
  readRunStopReason,
  TERMINAL_WORKFLOW_STATUSES,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { cliProgramArguments } from '../utils/cli-program-arguments';
import { detachedChildEnv } from '../utils/detached-run-control';
import { spawnDetachedCli } from '../utils/run-job-escape';
import { writeStderr } from '../utils/stdout';
import { formatWaitOutcome } from './workflow-inspect';
import { followRunTranscript } from './workflow-query';
import { printRefusedStart } from './workflow-run-output';
import { resolveRunTranscriptPath } from './workflow-shared';
import {
  drainTranscript,
  finishTranscriptDecode,
  TRANSCRIPT_POLL_INTERVAL_MS,
  transcriptOutput,
  type TranscriptReadState,
} from './workflow-transcript';
import { pendingDurableWait } from './workflow-wait-continuation';

/** The exit code of a follow Ctrl-C stopped, as a shell reports a SIGINT. */
const INTERRUPTED_EXIT = 130;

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

type Admission = { runId: string } | { ended: string };

/** Why a start whose binding does not read ends its follow: no drain prepares or runs it. */
function unreadableEnd(receipt: StartReceiptInspection | null): { ended: string } | undefined {
  const damaged = receipt?.damagedBindings[0];
  return damaged && { ended: `The start does not read: ${damaged.error}` };
}

/**
 * Where a queued request stands: the run it admitted, why it ended, or undefined while queued.
 * A drain withdraws the request of a binding that does not read, so the receipt says which it was.
 */
async function queuedAdmission(
  host: Follow,
  receiptId: string,
  requestId: string
): Promise<Admission | undefined> {
  // A queued start's request id is the id of the run it creates once admitted.
  const request = await host.deps.store.getResourceStartRequest(requestId);
  if (request?.status === 'admitted') return { runId: requestId };
  if (request?.status === 'queued') return undefined;
  return (
    unreadableEnd(await host.deps.store.getStartReceipt(receiptId)) ?? {
      ended: `The queued start ${requestId} was ${request?.status ?? 'removed'}.`,
    }
  );
}

/**
 * Where a start no drain has prepared stands: admitted, queued (its request id), refused,
 * unreadable, which no drain prepares, or undefined while it waits for a drain.
 */
async function receiptAdmission(
  host: Follow,
  receiptId: string
): Promise<Admission | { queued: string } | undefined> {
  const receipt = await host.deps.store.getStartReceipt(receiptId);
  const unreadable = unreadableEnd(receipt);
  if (unreadable) return unreadable;
  const binding = receipt?.bindings[0];
  if (binding?.status === 'rejected')
    return { ended: `The start was refused: ${binding.error ?? 'no reason was recorded'}` };
  const disposition = binding?.disposition;
  if (disposition?.status === 'admitted') return { runId: disposition.runId };
  if (disposition?.status === 'queued') return { queued: disposition.requestId };
  return undefined;
}

/**
 * The run a start admitted, once its host admits it: a queued start waits for a slot, and a
 * start no drain has prepared yet waits for one. Else why it never ran, or undefined when the
 * follow was stopped first.
 */
async function admittedRun(
  host: Follow,
  start: RunStarted,
  signal: AbortSignal
): Promise<Admission | undefined> {
  let queued = start.status === 'queued' ? start.runId : null;
  while (!signal.aborted) {
    const read =
      queued === null
        ? await receiptAdmission(host, start.receiptId)
        : await queuedAdmission(host, start.receiptId, queued);
    if (read !== undefined && 'queued' in read) queued = read.queued;
    else if (read !== undefined) return read;
    await pause(signal);
  }
  return undefined;
}

/**
 * Whether `run`, as last read, ends the follow: it ended, or it waits for an operator. A run
 * paused on a time or event wait, or on its child runs, goes on by itself; at a wait's deadline
 * (or once its event is signalled) one detached wake pass is started for it, once per wait.
 */
function settlesFollow(cwd: string): (run: WorkflowRun) => Promise<boolean> {
  const woken = new Set<string>();
  return async run => {
    if (TERMINAL_WORKFLOW_STATUSES.includes(run.status)) return true;
    if (run.status !== 'paused') return false;
    const wait = pendingDurableWait(run);
    if (wait === undefined) return runAttention(run)?.kind !== 'blocked_on_children';
    const key = `${wait.stepName}@${wait.cursor.resumeAt}`;
    const due = wait.signaled || Date.parse(wait.cursor.resumeAt) <= Date.now();
    if (due && !woken.has(key)) {
      woken.add(key);
      await spawnDetachedCli(
        [...cliProgramArguments(), 'workflow', 'wake'],
        cwd,
        detachedChildEnv(false),
        join(getArchonHome(), 'logs', `follow-wake-${run.id}.log`)
      );
    }
    return false;
  };
}

/**
 * What a follow prints of the run it ended on, and its exit code: its result, or the wait it is
 * on. A run its own `cancel:` node ended stopped on purpose, so it exits 0 as the engine's result
 * counts it. A run refused in preflight wrote no transcript, so its refusal comes first.
 */
function endOf(run: WorkflowRun): { line: string | undefined; code: number } {
  if (run.status === 'completed') return { line: undefined, code: 0 };
  const byNode = run.status === 'cancelled' ? readCancelledByNode(run.metadata) : undefined;
  if (byNode !== undefined) return { line: cancelledByNodeLabel(byNode), code: 0 };
  if (TERMINAL_WORKFLOW_STATUSES.includes(run.status)) {
    const inspect = `Workflow run ${run.id} ${run.status}. Inspect it: archon workflow get ${run.id}`;
    const refusal =
      run.status === 'failed'
        ? preflightRefusalText(readRunStopReason(run.metadata), run.metadata.error)
        : undefined;
    return { line: refusal === undefined ? inspect : `${refusal}\n${inspect}`, code: 1 };
  }
  const attention = runAttention(run);
  return {
    line:
      attention === null
        ? `Workflow run ${run.id} is ${run.status}.`
        : formatWaitOutcome(run.id, { kind: 'attention', attention }),
    code: 0,
  };
}

/** Follow run `runId`'s transcript until it ends or waits for an operator, or `signal` stops it. */
async function followRun(
  host: Follow,
  runId: string,
  cwd: string,
  signal: AbortSignal
): Promise<number> {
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
  const run = await followRunTranscript(
    host,
    runId,
    transcriptPath,
    state,
    settlesFollow(cwd),
    signal
  );
  await drainTranscript(transcriptPath, state);
  await finishTranscriptDecode(state);
  if (signal.aborted) return INTERRUPTED_EXIT;
  const { line, code } = endOf(run);
  if (line !== undefined) console.error(line);
  // A next stage the run's end could not start, and how to start it.
  printRefusedStart(run);
  return code;
}

/**
 * Follow the run a start admitted, or will admit once queued, to its end: 0 when it completed or
 * its own `cancel:` node ended it, 1 when it failed or was cancelled otherwise, 0 when it waits
 * for an operator, which the last line says,
 * and 130 when Ctrl-C stopped the follow, which leaves the run running. `onAdmitted` hears the
 * run id once the start is admitted, before its transcript.
 */
export async function followStartedRun(
  host: Follow,
  start: RunStarted,
  cwd: string,
  onAdmitted?: (runId: string) => Promise<void>
): Promise<number> {
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.on('SIGINT', stop);
  try {
    const admitted = await admittedRun(host, start, controller.signal);
    if (admitted !== undefined && 'ended' in admitted) {
      console.error(`Error: ${admitted.ended}`);
      return 1;
    }
    if (admitted !== undefined) await onAdmitted?.(admitted.runId);
    const code =
      admitted === undefined
        ? INTERRUPTED_EXIT
        : await followRun(host, admitted.runId, cwd, controller.signal);
    if (code === INTERRUPTED_EXIT) {
      const runId = admitted?.runId ?? start.runId;
      console.error(
        runId === null
          ? `Stopped following; the start keeps waiting for its host. Inspect it: archon trigger inspect ${start.receiptId}`
          : `Stopped following; run ${runId} keeps running. Cancel it with: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'cancel', runId)}`
      );
    }
    return code;
  } finally {
    process.off('SIGINT', stop);
  }
}
