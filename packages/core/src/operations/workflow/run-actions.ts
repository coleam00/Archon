import {
  RESUMABLE_WORKFLOW_STATUSES,
  TERMINAL_WORKFLOW_STATUSES,
  attentionForm,
  readWorkflowWaitContext,
  pausedAttentionWait,
  readExecutionOwner,
  recordedResumeRefusal,
  runFilesRetiredMessage,
} from '@archon/workflows/schemas/workflow-run';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { restartFrom } from '@archon/workflows/schemas/resource-start';
import type { DashboardWorkflowRun } from '@archon/workflows/schemas/workflow-run-listing';
import { supersedesCommand, type IWorkflowStore } from '@archon/workflows/store';
import { runExecutor } from '@archon/workflows/run-attention-resolution';
import { unprovenOwnerAdvice } from '../../services/run-owner-endpoint';
import {
  signalWorkflowWaitRequestSchema,
  type SignalWorkflowWaitRequest,
} from '../../schemas/workflow-run';
import type { RunActor } from '../run-authorization';
import { hostname } from 'node:os';
import { getLog, type OperationContext } from './context';
import { isSubrun } from './teardown';
import { removeRunFiles, type RunFilesReport } from '../../services/cleanup/run-files';
import { ResumeRefusedError } from './resume-refusal';

export interface WorkflowStatusData {
  runs: DashboardWorkflowRun[];
}

export async function signalWorkflowWait(
  ctx: OperationContext,
  runId: string,
  request: SignalWorkflowWaitRequest,
  actor: RunActor
): Promise<{ signaled: boolean }> {
  const run = await ctx.getRunOrThrow(runId, 'operations.workflow_signal_lookup_failed');
  await ctx.assertMayAct(run, actor, 'signal');
  const wait = readWorkflowWaitContext(run.metadata?.wait);
  const { event, occurrence, resumeAt, payload } = signalWorkflowWaitRequestSchema.parse(request);
  if (
    wait?.kind !== 'event' ||
    wait.event !== event ||
    (occurrence !== undefined && wait.pauseId !== occurrence) ||
    (resumeAt !== undefined && wait.resumeAt !== resumeAt)
  )
    return { signaled: false };
  return ctx.store.signalWorkflowWait(runId, wait, payload);
}

/**
 * Delete a terminal run's row, then its files. A file that cannot be removed is logged with
 * its path and returned in the report; the row stays deleted, and
 * `archon workflow cleanup --orphans` removes the file later.
 */
export async function deleteWorkflowRun(
  ctx: OperationContext,
  runId: string,
  actor: RunActor
): Promise<RunFilesReport> {
  const run = await ctx.getRunOrThrow(runId, 'operations.workflow_delete_lookup_failed');
  await ctx.assertMayAct(run, actor, 'delete');
  if (!TERMINAL_WORKFLOW_STATUSES.includes(run.status))
    throw new Error(`Cannot delete workflow in '${run.status}' status — cancel it first`);
  await ctx.store.deleteWorkflowRun(runId);
  const report = await removeRunFiles([run], ctx.store);
  if (report.failed.length > 0 || report.unlocated.length > 0)
    getLog().warn(
      { runId, failed: report.failed, unlocated: report.unlocated },
      'operations.workflow_run_files_remove_failed'
    );
  return report;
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
 * A failed or paused run resumes. A `running` run resumes only when no owner answers for
 * it ({@link assertNoLiveOwner}): its process was killed and left it `running`. The store's
 * resume then pins the execution claim read here, so of two resumers only one wins.
 */
export async function resumeWorkflow(
  ctx: OperationContext,
  runId: string,
  actor: RunActor
): Promise<WorkflowRun> {
  const run = await ctx.getRunOrThrow(runId, 'operations.workflow_resume_lookup_failed');
  await ctx.assertMayAct(run, actor, 'resume');
  // What the record alone refuses, decided where attention's `resumable` decides it.
  const refusal = recordedResumeRefusal(run);
  if (refusal === 'files_retired') {
    // Its frozen source and artifacts are gone; a restart reads only its row.
    const retired = runFilesRetiredMessage(run) ?? '';
    const restart = restartCommandFor(run);
    throw notResumableError(
      restart ? `${retired} Start it again with: ${restart}` : retired,
      restart
    );
  }
  if (run.status === 'running') {
    await assertNoLiveOwner(ctx, run);
    if (refusal === 'no_checkout') throw noCheckoutError(run);
    return run;
  }
  // Abandon removes a run's worktree, so a cancelled run has no checkout left to continue.
  // The text does not say "abandoned": a cancel with a live owner also ends it cancelled.
  const restart = restartCommandFor(run);
  if (run.status === 'cancelled' && restart) {
    throw notResumableError(
      `Run ${run.id} was cancelled, so there is nothing to resume. ` +
        `Start it again from its record, without its completed nodes, with: ${restart}`,
      restart
    );
  }
  if (!RESUMABLE_WORKFLOW_STATUSES.includes(run.status)) {
    throw notResumableError(
      `Cannot resume run with status '${run.status}'. Only failed, paused, or running runs ` +
        'whose owner is gone can be resumed.'
    );
  }
  // A bare resume continues a message-form wait with empty text, which keeps waits from
  // before answers continuable. Any other form has no answer to continue with.
  const wait = pausedAttentionWait(run);
  if (wait !== undefined && wait.answer === undefined && attentionForm(wait) !== 'message') {
    throw new ResumeRefusedError({
      kind: 'awaiting_answer',
      message:
        `Run ${run.id} is waiting for an answer to its '${attentionForm(wait)}' attention wait. ` +
        'Answer it with answer instead of resuming it.',
    });
  }
  if (refusal === 'no_checkout') throw noCheckoutError(run);
  return run;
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
 * The command that starts a run again from its record (`supersedesCommand`), fresh, without its
 * completed nodes.
 *
 * A `workflow:` sub-run gets none, also after its parent was deleted: restarting it alone
 * would run the child outside its parent, and the parent is the run to resume or abandon. A
 * run on a pull request's head gets none either: the restart route refuses it (`restartFrom`).
 */
export function restartCommandFor(
  run: Pick<WorkflowRun, 'id' | 'parent_run_id' | 'metadata'>
): string | undefined {
  return isSubrun(run) || restartFrom(run) === 'binding' ? undefined : supersedesCommand(run.id);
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
      (restart ? ` Start it again with: ${restart}` : ''),
    restart
  );
}

/**
 * Refuse to resume a `running` run unless this process can tell its owner is gone, by
 * the rule attention lists a lost owner with (`runExecutor`). The process that executes a run
 * may have published its endpoint for another run of the tree, an ancestor or a sub-run, so
 * each one that records the same process is asked too. Only proof counts as gone
 * (`RunOwnerProbe`): an owner that does not answer may be busy or hung, so it is refused.
 * A recorded owner on another host or user, the run's own or the ancestor's it ran under,
 * cannot be asked from here, so it is refused rather than assumed dead. A run with no
 * recorded owner (from before owner recording) and nothing answering resumes.
 */
async function assertNoLiveOwner(ctx: OperationContext, run: WorkflowRun): Promise<void> {
  const executor = await runExecutor(ctx.store, run);
  const recorded = executor.recordedOwner;
  const ownerName = recorded
    ? `host ${recorded.host}, pid ${String(recorded.pid)}`
    : 'no recorded owner';
  const notChanged = `Resuming it would start a second executor, so run ${run.id} was not changed.`;
  for await (const id of executor.endpointRunIds()) {
    const probe = await ctx.probeRunOwner(id);
    if (probe === 'absent') continue;
    const at = id === run.id ? '' : ` at run ${id}`;
    if (probe === 'unproven')
      throw new ResumeRefusedError({
        kind: 'owner_unreachable',
        message:
          `Run ${run.id} is marked running and its process (${ownerName}) could not be reached${at}, ` +
          `so it may still be running. The run was not changed. ${unprovenOwnerAdvice(id)}`,
      });
    throw new ResumeRefusedError({
      kind: 'live_owner',
      message: `Run ${run.id} is still running: its owner (${ownerName}) answers on this host${at}. ${notChanged}`,
    });
  }
  const where = unreachableOwner(recorded);
  if (where !== undefined) {
    throw new ResumeRefusedError({
      kind: 'owner_unreachable',
      message:
        `Run ${run.id} is marked running and its recorded owner ran ${where}. ` +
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

/**
 * Reset persisted per-node provider sessions for a workflow.
 *
 * Filter: workflow_name is required; scope_key narrows to one conversation (or
 * other scope), node_id narrows to one node within that scope. Omitting both
 * scope_key and node_id deletes every row for the workflow across all scopes.
 *
 * Returns the row count deleted.
 */
export async function resetWorkflowNodeSessions(
  ctx: OperationContext,
  filter: Parameters<IWorkflowStore['deleteWorkflowNodeSessions']>[0]
): Promise<{ deleted: number }> {
  try {
    return await ctx.store.deleteWorkflowNodeSessions(filter);
  } catch (error) {
    const err = error as Error;
    getLog().error(
      { err, errorType: err.constructor.name, ...filter },
      'operations.workflow_reset_node_sessions_failed'
    );
    throw new Error(`Failed to reset workflow node sessions: ${err.message}`);
  }
}
