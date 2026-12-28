/**
 * What `archon workflow run` does after the `runStart` operation recorded and drained its
 * start: follow the run's transcript to its end and exit with its result. Following only reads:
 * Ctrl-C stops the follow and leaves the start queued, or its run running or paused, and says how
 * to end it.
 *
 * A run paused on a time, event or usage-limit wait continues by a wake pass. A laptop may have
 * no wake job, so once the wait is due the follower starts one pass of `archon workflow wake`
 * detached: the pass's claims make it safe beside a server or a wake job, and the run it
 * continues is not this process's, so Ctrl-C still leaves it running. A usage-limit wait is also
 * announced, since an operator can end it sooner by switching the credential, which gets a pass
 * of its own.
 */
import { join } from 'node:path';
import { getArchonHome } from '@archon/paths';
import { archonCliInvocation } from '@archon/paths/cli-command';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { RunStarted } from '@archon/core/operations/run-start-operation';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import { runAttentionLines } from '@archon/workflows/attention-text';
import { readRunLimit, type LimitFailure } from '@archon/workflows/node-record-reader';
import { runAttention } from '@archon/workflows/schemas/run-attention';
import {
  cancelledByNodeLabel,
  preflightRefusalText,
  readCancelledByNode,
} from '@archon/workflows/schemas/run-terminal-reason';
import { runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import { pausedUsageLimitWait, workflowWaitDue } from '@archon/workflows/schemas/run-wait';
import {
  readRunStopReason,
  TERMINAL_WORKFLOW_STATUSES,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { withdrawCommand } from '@archon/workflows/trigger-commands';
import { detachedChildEnv } from '../utils/detached-run-control';
import { spawnDetachedCli } from '../utils/run-job-escape';
import { writeStderr } from '../utils/stdout';
import { ownerLostCommands } from './workflow-attention-text';
import { followOwner } from './workflow-follow-owner';
import { formatWaitOutcome } from './workflow-inspect';
import { followRunTranscript } from './workflow-query';
import { printRefusedStart } from './workflow-run-output';
import { getLog, resolveRunTranscriptPath } from './workflow-shared';
import {
  drainTranscript,
  finishTranscriptDecode,
  TRANSCRIPT_POLL_INTERVAL_MS,
  transcriptOutput,
  type TranscriptReadState,
} from './workflow-transcript';
import {
  pendingDurableWait,
  usageLimitReleasedEarly,
  WAIT_CONTINUATION_POLL_MS,
} from './workflow-wait-continuation';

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

/**
 * Where a followed start stands: queued under a request id, admitted as a run, or ended without
 * one. A start no drain has prepared has no standing yet.
 */
type Standing = { queued: string } | { runId: string } | { ended: string };

/** Why a start whose binding does not read ends its follow: no drain prepares or runs it. */
function unreadableEnd(receipt: StartReceiptInspection | null): { ended: string } | undefined {
  const damaged = receipt?.damagedBindings[0];
  return damaged && { ended: `The start does not read: ${damaged.error}` };
}

/**
 * Where a queued request stands: still queued, the run it admitted, or why it ended.
 * A drain withdraws the request of a binding that does not read, so the receipt says which it was.
 */
async function queuedAdmission(
  host: Follow,
  receiptId: string,
  requestId: string
): Promise<Standing> {
  // A queued start's request id is the id of the run it creates once admitted.
  const request = await host.deps.store.getResourceStartRequest(requestId);
  if (request?.status === 'admitted') return { runId: requestId };
  if (request?.status === 'queued') return { queued: requestId };
  return (
    unreadableEnd(await host.deps.store.getStartReceipt(receiptId)) ?? {
      ended: `The queued start ${requestId} was ${request?.status ?? 'removed'}.`,
    }
  );
}

/**
 * Where a start no drain has prepared stands: admitted, queued (its request id), refused,
 * withdrawn, unreadable, which no drain prepares, or undefined while it waits for a drain.
 */
async function receiptAdmission(host: Follow, receiptId: string): Promise<Standing | undefined> {
  const receipt = await host.deps.store.getStartReceipt(receiptId);
  const unreadable = unreadableEnd(receipt);
  if (unreadable) return unreadable;
  const binding = receipt?.bindings[0];
  if (binding?.status === 'rejected')
    return { ended: `The start was refused: ${binding.error ?? 'no reason was recorded'}` };
  if (binding?.withdrawn) return { ended: `The start ${receiptId} was withdrawn before it ran.` };
  const disposition = binding?.disposition;
  if (disposition?.status === 'admitted') return { runId: disposition.runId };
  if (disposition?.status === 'queued') return { queued: disposition.requestId };
  return undefined;
}

/**
 * Wait until a start is admitted or ends: a queued start waits for a slot, and a start no drain
 * has prepared yet waits for one. When `signal` stops the wait, where the start last stood:
 * queued, or undefined when no drain had prepared it.
 */
async function awaitStart(
  host: Follow,
  start: RunStarted,
  signal: AbortSignal
): Promise<Standing | undefined> {
  let standing: { queued: string } | undefined =
    start.status === 'queued' && start.runId !== null ? { queued: start.runId } : undefined;
  while (!signal.aborted) {
    const read: Standing | undefined =
      standing === undefined
        ? await receiptAdmission(host, start.receiptId)
        : await queuedAdmission(host, start.receiptId, standing.queued);
    if (read !== undefined && !('queued' in read)) return read;
    standing = read;
    await pause(signal);
  }
  return standing;
}

/**
 * Say what a run paused on a usage limit waits for, as `workflow get` does, and that this command
 * wakes it. On stderr: stdout carries the transcript.
 */
async function printUsageLimitPause(host: Follow, run: WorkflowRun): Promise<void> {
  let limit: LimitFailure | undefined;
  try {
    limit = await readRunLimit(host.deps.store, run);
  } catch (error) {
    // An event row that cannot be read must not end the follow: without a wake job, the follow is
    // what wakes the run. The lines then name no credential and offer no switch.
    getLog().warn({ err: error as Error, runId: run.id }, 'cli.follow_usage_limit_read_failed');
  }
  console.error('Workflow paused.');
  for (const line of runAttentionLines(CLI_WORKFLOW_SURFACE, run, limit))
    console.error(`  ${line}`);
  console.error(
    '  This command wakes the run when it comes due; Ctrl-C stops following and leaves the run paused.'
  );
}

/**
 * Whether `run`, as last read, ends the follow: it ended, or it waits for an operator. A run
 * paused on a time, event or usage-limit wait, or on its child runs, goes on by itself; at a
 * wait's deadline (or once its event is signalled) one detached wake pass is started for it, once
 * per wait. A switch of credential default that releases a usage-limit wait sooner gets one pass
 * too, and the deadline keeps its own in case that one did not continue the run. A usage-limit
 * wait is announced when first seen, once per wait. A paused run asked to stop has not ended
 * either: its executor records that.
 */
function settlesFollow(host: Follow, cwd: string): (run: WorkflowRun) => Promise<boolean> {
  const announced = new Set<string>();
  const woken = new Set<string>();
  let nextReleaseReadAt = 0;
  /** `usageLimitReleasedEarly`, read far less often than the transcript is polled. */
  const releasedEarly = async (run: WorkflowRun): Promise<boolean> => {
    if (Date.now() < nextReleaseReadAt) return false;
    nextReleaseReadAt = Date.now() + WAIT_CONTINUATION_POLL_MS;
    return await usageLimitReleasedEarly(host, run);
  };
  return async run => {
    if (TERMINAL_WORKFLOW_STATUSES.includes(run.status)) return true;
    if (run.status !== 'paused' || runStopRequest(run) !== undefined) return false;
    const wait = pendingDurableWait(run);
    if (wait === undefined) return runAttention(run)?.kind !== 'blocked_on_children';
    const key = `${wait.stepName}@${wait.cursor.resumeAt}#${wait.cursor.pauseId ?? ''}`;
    if (pausedUsageLimitWait(run) !== undefined && !announced.has(key)) {
      announced.add(key);
      await printUsageLimitPause(host, run);
    }
    const due = workflowWaitDue(wait.context, Date.now());
    const pass = due ? key : `${key} released`;
    if (woken.has(pass) || !(due || (await releasedEarly(run)))) return false;
    woken.add(pass);
    await spawnDetachedCli(
      [...archonCliInvocation(), 'workflow', 'wake'],
      cwd,
      detachedChildEnv(false),
      join(getArchonHome(), 'logs', `follow-wake-${run.id}.log`)
    );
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
 * What a follow says when nothing executes `run` any more, which it leaves as it is. A run asked
 * to stop can only be ended: resume refuses it.
 */
function ownerLostEnd(run: WorkflowRun): string {
  const next =
    runStopRequest(run) === undefined
      ? ownerLostCommands(run.id)
      : `End it with: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id)}`;
  return `Run ${run.id} is ${run.status} but its owner is gone. ${next}`;
}

/**
 * Follow run `runId`'s transcript until it ends, waits for an operator or loses the process that
 * executes it, or `signal` stops it.
 */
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
  const settles = settlesFollow(host, cwd);
  const owner = followOwner(host);
  let ownerLost = false;
  let run: WorkflowRun;
  try {
    run = await followRunTranscript(
      host,
      runId,
      transcriptPath,
      state,
      async read => (await settles(read)) || (ownerLost = owner.lost(read)),
      signal
    );
  } finally {
    owner.close();
  }
  await drainTranscript(transcriptPath, state);
  await finishTranscriptDecode(state);
  if (signal.aborted) {
    printStoppedFollowing(run);
    return INTERRUPTED_EXIT;
  }
  if (ownerLost) {
    console.error(ownerLostEnd(run));
    return 1;
  }
  const { line, code } = endOf(run);
  if (line !== undefined) console.error(line);
  // A next stage the run's end could not start, and how to start it.
  printRefusedStart(run);
  return code;
}

/**
 * Follow the run a start admitted, or will admit once queued, to its end: 0 when it completed or
 * its own `cancel:` node ended it, 1 when it failed, was cancelled otherwise or lost the process
 * that executes it, 0 when it waits
 * for an operator, which the last line says, and 130 when Ctrl-C stopped the follow, which leaves
 * the start or its run as it is. `onAdmitted` hears the run id once the start is admitted, before
 * its transcript.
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
    const standing = await awaitStart(host, start, controller.signal);
    if (standing === undefined) {
      console.error(
        `Stopped following; the start keeps waiting for its host. Inspect it: archon trigger inspect ${start.receiptId}, or withdraw it with: ${withdrawCommand(start.receiptId)}`
      );
      return INTERRUPTED_EXIT;
    }
    if ('queued' in standing) {
      console.error(
        `Stopped following; start ${standing.queued} is still queued. Withdraw it with: ${withdrawCommand(standing.queued)}`
      );
      return INTERRUPTED_EXIT;
    }
    if ('ended' in standing) {
      console.error(`Error: ${standing.ended}`);
      return 1;
    }
    await onAdmitted?.(standing.runId);
    return await followRun(host, standing.runId, cwd, controller.signal);
  } finally {
    process.off('SIGINT', stop);
  }
}
