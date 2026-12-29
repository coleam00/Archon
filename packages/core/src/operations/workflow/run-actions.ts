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
import { runStatusText, runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import {
  capturedSourceFailureMessage,
  type WorkflowSourceGoneError,
} from '@archon/workflows/run-source';
import { recordedSourceGone } from '@archon/workflows/workflow-source';
import {
  WorkflowNotResumableError,
  executionClaim,
  type IWorkflowStore,
} from '@archon/workflows/store';
import type { DashboardWorkflowRun } from '@archon/workflows/schemas/workflow-run-listing';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { restartRefusalOf } from '../../workflows/run-restart';
import { unprovenOwnerAdvice } from '../../services/run-owner-endpoint';
import type { RunActor } from '../run-authorization';
import { hostname } from 'node:os';
import { getLog, type OperationContext } from './context';
import { ResumeRefusedError } from './resume-refusal';
import { probeRunExecutor } from './run-executor-probe';

export interface WorkflowStatusData {
  runs: DashboardWorkflowRun[];
}

/** How many active runs one listing page holds; the dashboard shows one page. */
const ACTIVE_RUNS_PAGE = 50;

/**
 * List running and paused workflow runs, optionally scoped to one codebase: one page, or with
 * `every`, every page, for a read whose answer must be complete.
 */
export async function getWorkflowStatus(
  ctx: OperationContext,
  options?: { codebaseId?: string; every?: boolean }
): Promise<WorkflowStatusData> {
  const scope = options?.codebaseId ? { codebaseId: options.codebaseId } : {};
  if (!options?.every) {
    const { runs } = await ctx.store.listWorkflowRuns({
      status: ['running', 'paused'],
      limit: ACTIVE_RUNS_PAGE,
      ...scope,
    });
    return { runs };
  }
  // The store caps a page whether or not a limit is passed, and its `total` counts every
  // status, so the read walks pages until one comes back short.
  const runs: WorkflowStatusData['runs'] = [];
  for (let offset = 0; ; offset += ACTIVE_RUNS_PAGE) {
    const page = await ctx.store.listWorkflowRuns({
      status: ['running', 'paused'],
      limit: ACTIVE_RUNS_PAGE,
      offset,
      ...scope,
    });
    runs.push(...page.runs);
    if (page.runs.length < ACTIVE_RUNS_PAGE) break;
  }
  return { runs };
}

/**
 * Validate that a run can be resumed and return it.
 * Does NOT execute the workflow — callers decide whether to run.
 *
 * A failed or paused run resumes. A `running` run, or a paused one asked to stop, resumes only
 * when no owner answers for it ({@link assertNoLiveOwner}). The store's resume then pins the
 * execution claim read here, so of two resumers only one wins.
 */
export async function resumeWorkflow(
  ctx: OperationContext,
  runId: string,
  actor: RunActor
): Promise<WorkflowRun> {
  const run = await ctx.getRunOrThrow(runId, 'operations.workflow_resume_lookup_failed');
  await ctx.assertMayAct(run, actor, 'resume');
  // What the record alone refuses, by the rule attention reads too (`readFailedResumeRefusal`).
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
  const wait = pausedAttentionWait(run);
  if (wait !== undefined && wait.answer === undefined && attentionForm(wait) !== 'message') {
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
 * `run`, admitted, unless its stored source is gone (then the resume fails it,
 * `failOnGoneSource`), or it has no checkout. A gone source is checked first, so a paused run
 * that lacks both is failed rather than left paused behind a resume that cannot work.
 */
async function admitWithSource(
  ctx: OperationContext,
  run: WorkflowRun,
  refusal: 'no_checkout' | undefined
): Promise<WorkflowRun> {
  const gone = await recordedSourceGone(run.metadata);
  if (gone) return failOnGoneSource(ctx.store, run, gone);
  if (refusal === 'no_checkout') throw noCheckoutError(run);
  return run;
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
 * without its completed nodes, or none when its record refuses a restart (`restartRefusalOf`):
 * a `workflow:` sub-run, a run on a pull request's head, or an unreadable source record.
 */
export function restartCommandFor(
  run: Pick<WorkflowRun, 'id' | 'parent_run_id' | 'metadata'>
): string | undefined {
  return restartRefusalOf(run) === undefined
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
