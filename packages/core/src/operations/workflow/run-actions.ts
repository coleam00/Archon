import {
  RESUMABLE_WORKFLOW_STATUSES,
  attentionForm,
  isScheduledWorkflowResume,
  pausedAttentionWait,
  readExecutionOwner,
  recordedResumeRefusal,
  removedPauseRefusal,
  runFilesRetiredMessage,
} from '@archon/workflows/schemas/workflow-run';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { capturedWorkflowLoadError } from '@archon/workflows/captured-workflow-load';
import { startAgainOf } from '@archon/workflows/schemas/restart-from';
import type { RerunRequest } from '@archon/workflows/schemas/run-rerun';
import { runStatusText, runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import {
  capturedSourceFailureMessage,
  type WorkflowSourceGoneError,
} from '@archon/workflows/run-source';
import { otherHomeName } from '@archon/workflows/run-failed-text';
import { locateRunSource } from '@archon/workflows/workflow-source';
import {
  WorkflowNotResumableError,
  executionClaim,
  type IWorkflowStore,
} from '@archon/workflows/store';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { unprovenOwnerAdvice } from '../../services/run-owner-endpoint';
import type { RunActor } from '../run-authorization';
import { hostname } from 'node:os';
import { getLog, type OperationContext } from './context';
import { ResumeRefusedError } from './resume-refusal';
import { probeRunExecutor } from './run-executor-probe';

/**
 * Validate that a run can be resumed and return it.
 * Does NOT execute the workflow — callers decide whether to run.
 *
 * A failed or paused run resumes. A `running` run, or a paused one asked to stop, resumes only
 * when no owner answers for it ({@link assertNoLiveOwner}). The store's resume then pins the
 * execution claim read here, so of two resumers only one wins.
 *
 * With `rerun` a run that waits for an answer resumes too: there is work to do. A wait outside
 * the steps done again then asks the same question again.
 */
export async function resumeWorkflow(
  ctx: OperationContext,
  runId: string,
  actor: RunActor,
  rerun?: RerunRequest
): Promise<WorkflowRun> {
  const run = await ctx.getRunOrThrow(runId, 'operations.workflow_resume_lookup_failed');
  await ctx.assertMayAct(run, actor, 'resume');
  // What the record alone refuses, by the rule attention reads too (`readFailedResume`).
  // A missing checkout is refused only after the source probe (`admitWithSource`).
  const refusal = recordedResumeRefusal(run);
  if (refusal === 'files_retired' || refusal === 'source_unavailable') {
    throw recordRefusalError(run, refusal);
  }
  if (run.status === 'running') {
    await assertNoLiveOwner(ctx, run);
    return admitWithSource(ctx, run, refusal);
  }
  // Asked to stop: its executor may still be ending it. Once none is, an explicit resume clears
  // the request, and a wait nobody answered asks again.
  if (runStopRequest(run) !== undefined) await assertNoLiveOwner(ctx, run);
  // Abandon removes a run's worktree, so a cancelled run has no checkout left to continue.
  // The text does not say "abandoned": a cancel with a live owner also ends it cancelled.
  const restart = restartCommandFor(run);
  if (run.status === 'cancelled' && restart) {
    throw notResumableError(
      `Run ${run.id} was cancelled, so there is nothing to resume. ` +
        `Start it again from its record, without its completed nodes, with runRestart (on the CLI: \`${restart}\`).`,
      restart
    );
  }
  if (!RESUMABLE_WORKFLOW_STATUSES.includes(run.status)) {
    throw notResumableError(
      `Cannot resume run with status '${run.status}'. Only failed, paused, or running runs ` +
        'whose owner is gone can be resumed.'
    );
  }
  // A pause an older version recorded in a shape this build removed takes only abandon, as
  // attention says; the engine's claim refuses it too, by the same rule.
  const removed = removedPauseRefusal(run);
  if (removed !== undefined) throw notResumableError(removed);
  // A bare resume continues a message-form wait with empty text. Any other form has no
  // answer to continue with.
  const wait = rerun === undefined ? pausedAttentionWait(run) : undefined;
  if (wait !== undefined && wait.answer === undefined && attentionForm(wait) !== 'message') {
    // An answer is refused for the same reason (`withLoadRefusal`), so do not send anyone to it.
    const unloadable = await capturedWorkflowLoadError(run);
    if (unloadable !== undefined) throw unloadable;
    throw new ResumeRefusedError({
      kind: 'awaiting_answer',
      message:
        `Run ${run.id} is waiting for an answer to its '${attentionForm(wait)}' attention wait. ` +
        'Answer it with answer instead of resuming it.',
    });
  }
  return admitWithSource(ctx, run, refusal);
}

/**
 * `run`, admitted, unless its stored source is gone or not this home's (`assertSourceHere`), or
 * it has no checkout. The source is checked first, so a paused run that lacks both is failed
 * rather than left paused behind a resume that cannot work.
 */
async function admitWithSource(
  ctx: OperationContext,
  run: WorkflowRun,
  refusal: 'no_checkout' | undefined
): Promise<WorkflowRun> {
  await assertSourceHere(ctx.store, run);
  if (refusal === 'no_checkout') throw noCheckoutError(run);
  return run;
}

/**
 * Refuse a resume of `run` whose stored workflow files this home cannot continue it from
 * (`locateRunSource`). Only files that are gone settle the run (`failOnGoneSource`); a run of
 * another home, or one that names none, is refused unchanged.
 */
export async function assertSourceHere(
  store: Pick<
    IWorkflowStore,
    'canBeShared' | 'failWorkflowRun' | 'updateWorkflowRun' | 'getWorkflowRun'
  >,
  run: WorkflowRun
): Promise<void> {
  const source = await locateRunSource(store, run);
  switch (source.kind) {
    case 'here':
      return;
    case 'gone':
      return failOnGoneSource(store, run, source.error);
    case 'other_home':
      throw new ResumeRefusedError({ kind: 'other_home', ...otherHome(run.id, source.host) });
    case 'home_unknown':
      throw new ResumeRefusedError({
        kind: 'source_home_unknown',
        message:
          `Run ${run.id} was not continued: its workflow files are not on host ${hostname()} ` +
          `(${source.path}), and it does not record which machine has them. It stays ` +
          `${run.status}. Resume it on the machine that started it with ` +
          `\`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', run.id)}\`, or abandon it with ` +
          `\`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id)}\` if the files are gone.`,
      });
  }
}

/** Whose run `runId` is when another Archon home stored its files, and how it goes on there. */
export function otherHome(
  runId: string,
  host: string | undefined
): { host?: string; message: string } {
  return {
    ...(host === undefined ? {} : { host }),
    message:
      `Run ${runId} was not continued from this Archon home (on host ${hostname()}): it belongs to ` +
      `${otherHomeName(host)}, which has its workflow files. A wake pass there continues it once it is due, or ` +
      `resume it there with \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}\`. If ` +
      `that home is gone for good, abandon it with ` +
      `\`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}\`.`,
  };
}

/**
 * Settle a resume that found `run`'s stored source gone (its store entry or its link to it is
 * missing), and refuse it as `source_unavailable`. The link is never recreated, so no resume
 * can continue the run: a paused or `running` run is failed with stop reason
 * `source_unavailable`, as the executor fails it, and only while it carries the claim read
 * here. A failed run keeps its stop reason, and its scheduled resume is dropped so no wake
 * retries it. When another process moved the run since it was read, nothing is written and
 * the resume is refused as a lost claim.
 */
export async function failOnGoneSource(
  store: Pick<IWorkflowStore, 'failWorkflowRun' | 'updateWorkflowRun' | 'getWorkflowRun'>,
  run: WorkflowRun,
  gone: WorkflowSourceGoneError
): Promise<never> {
  getLog().warn({ runId: run.id, path: gone.path }, 'workflow.resume_source_gone');
  let outcome: string;
  if (run.status === 'failed') {
    if (isScheduledWorkflowResume(run.metadata.scheduled_resume))
      await store.updateWorkflowRun(run.id, { metadata: { scheduled_resume: null } });
    outcome = 'stays failed';
  } else {
    const { failed } = await store.failWorkflowRun(
      run.id,
      capturedSourceFailureMessage(gone.root, gone),
      {
        exitReason: 'source_unavailable',
        expectedExecutionClaim: executionClaim(run.metadata),
        pausedUnderClaim: true,
      }
    );
    if (!failed) {
      const fresh = await store.getWorkflowRun(run.id);
      throw new WorkflowNotResumableError(run.id, fresh?.status ?? 'unknown');
    }
    outcome = 'failed';
  }
  const restart = restartCommandFor(run);
  throw new ResumeRefusedError({
    kind: 'source_unavailable',
    message:
      `Run ${run.id} ${outcome}: its stored workflow source is gone (${gone.message}), so it ` +
      'cannot be resumed.' +
      (restart ? ` Start it again with runRestart (on the CLI: \`${restart}\`).` : ''),
    ...(restart === undefined ? {} : { restartCommand: restart }),
  });
}

/**
 * The final refusal of a run whose record alone ends it, naming its restart. Retention retired
 * its frozen source and artifacts, and a restart reads only its row. Or it already failed
 * because its workflow source could not be used: nothing is left to settle, and nothing is
 * written. The text does not say the store entry is gone, as the executor also records this
 * reason for a source this build cannot read or a capture it could not adopt.
 */
function recordRefusalError(
  run: WorkflowRun,
  refusal: 'files_retired' | 'source_unavailable'
): ResumeRefusedError {
  const restart = restartCommandFor(run);
  const restartLine = restart
    ? ` Start it again with runRestart (on the CLI: \`${restart}\`).`
    : '';
  if (refusal === 'files_retired') {
    return notResumableError(`${runFilesRetiredMessage(run) ?? ''}${restartLine}`, restart);
  }
  return new ResumeRefusedError({
    kind: 'source_unavailable',
    message:
      `Run ${run.id} failed because its workflow source could not be used (stop reason ` +
      `source_unavailable), so it cannot be resumed.${restartLine}`,
    ...(restart === undefined ? {} : { restartCommand: restart }),
  });
}

/** A `not_resumable` refusal, naming the restart command when the run has one. */
function notResumableError(message: string, restartCommand?: string): ResumeRefusedError {
  return new ResumeRefusedError(
    restartCommand === undefined
      ? { kind: 'not_resumable', message }
      : { kind: 'not_resumable', message, restartCommand }
  );
}

/**
 * The command that starts a run again from its record (`archon workflow restart`), fresh,
 * without its completed nodes, or none when its record refuses a restart (`startAgainOf`):
 * a `workflow:` sub-run, a run on a pull request's head, or an unreadable source record.
 */
export function restartCommandFor(
  run: Pick<WorkflowRun, 'id' | 'parent_run_id' | 'metadata'>
): string | undefined {
  return startAgainOf(run).from === 'record'
    ? spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', run.id)
    : undefined;
}

/**
 * The refusal of a run that has no checkout to continue in. A start fails this way when its
 * worktree could not be prepared: the run was recorded first, with no working path, and
 * failed before it got one. Preparing a checkout now would be a new start, so the refusal
 * names the command that makes one.
 */
function noCheckoutError(run: WorkflowRun): ResumeRefusedError {
  const restart = restartCommandFor(run);
  return notResumableError(
    `Run ${run.id} failed before its checkout was prepared, so there is nothing to resume.` +
      (restart ? ` Start it again with runRestart (on the CLI: \`${restart}\`).` : ''),
    restart
  );
}

/**
 * Refuse to resume a `running` run, or one asked to stop, unless this process can tell its owner is gone, by
 * the rule attention lists a lost owner with (`runExecutor`, asked by `probeRunExecutor`).
 * Only proof counts as gone (`RunOwnerProbe`): an owner that does not answer may be busy or hung, so it is refused.
 * A recorded owner on another host or user, the run's own or the ancestor's it ran under,
 * cannot be asked from here, so it is refused rather than assumed dead. A run with no
 * recorded owner (from before owner recording) and nothing answering resumes.
 */
async function assertNoLiveOwner(ctx: OperationContext, run: WorkflowRun): Promise<void> {
  const probe = await probeRunExecutor(ctx, run);
  const status = runStatusText(run);
  const [recorded] = probe.recordedOwners;
  const ownerName = recorded
    ? `host ${recorded.host}, pid ${String(recorded.pid)}`
    : 'no recorded owner';
  if (probe.kind !== 'absent') {
    const id = probe.endpointRunId;
    const at = id === run.id ? '' : ` at run ${id}`;
    if (probe.kind === 'unproven')
      throw new ResumeRefusedError({
        kind: 'owner_unreachable',
        message:
          `Run ${run.id} is marked ${status} and its process (${ownerName}) could not be reached${at}, ` +
          `so it may still be running. The run was not changed. ${unprovenOwnerAdvice(id)}`,
      });
    throw new ResumeRefusedError({
      kind: 'live_owner',
      message:
        `Run ${run.id} is still ${status}: its owner (${ownerName}) answers on this host${at}. ` +
        `Resuming it would start a second executor, so run ${run.id} was not changed. ` +
        `Resume it again once that process no longer answers at run ${id}, unless run ${run.id} has completed or been cancelled by then; the process need not exit.`,
    });
  }
  for (const owner of probe.recordedOwners) {
    const where = unreachableOwner(owner);
    if (where === undefined) continue;
    throw new ResumeRefusedError({
      kind: 'owner_unreachable',
      message:
        `Run ${run.id} is marked ${status} and its recorded owner ran ${where}. ` +
        `Its owner cannot be asked from here, so run ${run.id} was not changed. ` +
        'Resume it from that host and user, or abandon it if its process is gone.',
    });
  }
}

/**
 * Where a recorded owner runs when this process cannot ask it: on another host or as
 * another user. Undefined when it is local or none is recorded.
 */
export function unreachableOwner(
  recorded: ReturnType<typeof readExecutionOwner>
): string | undefined {
  if (!recorded) return undefined;
  const thisHost = hostname();
  const thisUid = process.getuid?.();
  if (recorded.host !== thisHost)
    return `on another host (${recorded.host}, pid ${String(recorded.pid)}); this is ${thisHost}`;
  if (recorded.uid !== undefined && thisUid !== undefined && recorded.uid !== thisUid)
    return `as another user (uid ${String(recorded.uid)}, pid ${String(recorded.pid)}); this is uid ${String(thisUid)}`;
  return undefined;
}
