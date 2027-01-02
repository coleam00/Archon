/** Re-entering a run paused on its sub-runs once they release it, and returning a paused run's slot. */
import { createLogger } from '@archon/paths';
import { isWorkflowExecutionInterruption } from './execution-interruption';
import type { ChildIsolationResolver } from './child-isolation';
import type { IWorkflowPlatform, WorkflowDeps } from './deps';
import { spellRunCommand } from './deps';
import { executeWorkflow, type ExecuteWorkflowOptions } from './executor';
import { WorkflowExecutionHandoffError } from './engine-port';
import { safeSendMessage } from './platform-messages';
import {
  CONTINUATION_REFUSED_METADATA_KEY,
  continuationRefusal,
} from './schemas/continuation-refusal';
import {
  assertResumeRequirements,
  ResumeRequirementUnmetError,
} from './utils/workflow-requirements';
import { resolveWorkflowName } from './router';
import { hydrateResumableRun } from './run-resume';
import { resolveContinuationWorkflow } from './run-source';
import { discoverWorkflowsWithConfig } from './workflow-discovery';
import { CapturedWorkflowLoadError } from './workflow-source';
import type {
  ResolvedWorkflow,
  WorkflowExecutionResult,
  WorkflowRun,
  WorkflowRunStatus,
} from './schemas';
import { isChildBlockReleased, readChildBlock } from './schemas';
import { checkoutUse, continuablePauseCursor } from './store';

/** Lazy-initialized logger, under the executor name these events have always carried. */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.executor');
  return cachedLog;
}

/**
 * After a `workflow:` sub-run reaches a terminal state, re-enter its PARENT run if
 * the parent is paused blocked on THIS child (#2121 Phase 2). This is the D5 hook
 * that turns a child's completion into a parent resume — the cross-run analogue of
 * a human approve, driven in the same process.
 *
 * No-op (guarded) when:
 *  - the parent is not 'paused' (synchronous first-run path: the parent is still
 *    'running' on the call stack — output threads directly from the returned outcome),
 *  - the parent is not blocked on sub-runs (`readChildBlock`),
 *  - a DIFFERENT child of the same parent terminated (childRunId mismatch), or
 *  - the parent still waits on other children (`isChildBlockReleased`).
 *
 * Failures before the parent resumes leave the child result intact. Once the parent
 * has resumed, lifecycle interruptions propagate because the child cannot report an
 * ordinary result while the parent lifecycle remains unresolved.
 *
 * `resolveChildIsolation` is a plain parameter rather than part of the resume state:
 * `executeWorkflow`'s resume state carries what was RECORDED about the prior run, and a resolver
 * is a live capability of the surface driving this process — it cannot be rehydrated
 * from a run row. It has to be forwarded because the parent picks up here *mid-DAG*:
 * a parent whose gated child just finished may still have `isolation: 'worktree'`
 * nodes ahead of it, and re-entering without the resolver fails them with
 * "requires an injected child-isolation resolver" even though the surface wired one.
 * The child's resolver is the right one to pass: a child inherits the parent's
 * `codebase_id`, and the resolver is codebase-bound and rejects a mismatch loudly.
 */
export async function maybeResumeParentRun(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  childRun: WorkflowRun,
  resolveChildIsolation?: ChildIsolationResolver
): Promise<void> {
  const parentRunId = childRun.parent_run_id;
  if (!parentRunId) return;

  // Surface a reconciliation failure to the user with a manual-recovery pointer
  // (per the repo's surface-ambiguous-state principle): the child terminated but the
  // parent stayed paused, so a log-only return leaves a stale "blocked on sub-run"
  // pause with no signal. Guarded (safeSendMessage never throws) so it honors the
  // never-throws contract. Only called once we've confirmed the parent IS blocked on
  // THIS child — never for the synchronous no-op or a different-child terminal.
  const notifyStuck = async (reason: string): Promise<void> => {
    await safeSendMessage(
      platform,
      conversationId,
      `⚠️ Sub-run \`${childRun.id.slice(0, 8)}\` finished, but its parent run ` +
        `\`${parentRunId.slice(0, 8)}\` couldn't auto-resume (${reason}). ` +
        `Resume it manually: \`${spellRunCommand(platform, 'resume', parentRunId)}\``
    );
  };

  let parent: WorkflowRun | null;
  try {
    parent = await deps.store.getWorkflowRun(parentRunId);
  } catch (err) {
    getLog().error(
      { err: err as Error, parentRunId, childRunId: childRun.id },
      'workflow.parent_resume_lookup_failed'
    );
    await notifyStuck('the parent run could not be looked up');
    return;
  }
  if (parent?.status !== 'paused') return; // synchronous no-op, or already resumed

  // "Parent blocked on THIS child" has one reader (readChildBlock), shared with the
  // abandon-strand detector (isRunBlockedOnChild) so the two can't drift.
  const block = readChildBlock(parent);
  // Paused on something else, or blocked on other children: not this hook's to continue.
  if (block === undefined || !block.childRunIds.includes(childRun.id)) return;

  // A parent waiting on several children would only re-pause on every child's finish
  // and send another "waiting" notice.
  try {
    if (!(await isChildBlockReleasedNow(deps, parent))) {
      getLog().info(
        { parentRunId, childRunId: childRun.id },
        'workflow.parent_resume_waiting_on_children'
      );
      return;
    }
  } catch (err) {
    getLog().error(
      { err: err as Error, parentRunId, childRunId: childRun.id },
      'workflow.parent_resume_children_lookup_failed'
    );
    await notifyStuck("the parent's sub-runs could not be looked up");
    return;
  }

  await continueBlockedRun(
    deps,
    platform,
    conversationId,
    parent,
    notifyStuck,
    { childRunId: childRun.id, childStatus: childRun.status },
    resolveChildIsolation
  );
}

/**
 * True when `run` is paused blocked on sub-runs that, as the store reads them now, release
 * it (`isChildBlockReleased`). False for any other run, and for one asked to stop, which
 * `readChildBlock` reads as not blocked: a resume would clear that request.
 */
export async function isChildBlockReleasedNow(
  deps: WorkflowDeps,
  run: WorkflowRun
): Promise<boolean> {
  const block = readChildBlock(run);
  if (block === undefined) return false;
  const statusById = new Map(
    (await deps.store.findChildRuns(run.id)).map(child => [child.id, child.status])
  );
  return isChildBlockReleased(block, id => statusById.get(id));
}

/**
 * Continue a paused run whose blocking child (or children) released it: resolve its
 * workflow from the source it started with, claim the resume, and execute it. Returns
 * the execution result, or undefined when it stood down (the run stays paused and
 * resumable, and `notifyStuck` has told the user, unless another resume won the claim).
 * A resumed run whose execution threw returns a failed result, after `notifyStuck` has
 * told the user; an interruption or handoff is rethrown.
 * `trigger` is log context only.
 */
export async function continueBlockedRun(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  parent: WorkflowRun,
  notifyStuck: (reason: string) => Promise<void>,
  trigger: { childRunId?: string; childStatus?: WorkflowRunStatus },
  resolveChildIsolation?: ChildIsolationResolver,
  onExecutionClaimed?: ExecuteWorkflowOptions['onExecutionClaimed']
): Promise<WorkflowExecutionResult | undefined> {
  const parentRunId = parent.id;
  const parentCwd = parent.working_path;
  if (!parentCwd) {
    getLog().warn(
      { parentRunId, childRunId: trigger.childRunId },
      'workflow.parent_resume_no_working_path'
    );
    await notifyStuck('the parent has no recorded working path');
    return undefined;
  }

  let parentWorkflow: ResolvedWorkflow | undefined;
  try {
    parentWorkflow = await resolveParentResumeWorkflow(deps, parent, parentCwd);
  } catch (err) {
    getLog().error({ err: err as Error, parentRunId }, 'workflow.parent_resume_discovery_failed');
    if (err instanceof CapturedWorkflowLoadError) {
      await recordParentRefusal(deps, parent, {
        kind: 'workflow_not_loadable',
        message: err.message,
      });
      await notifyStuck(err.message);
      return undefined;
    }
    await notifyStuck('workflow discovery failed');
    return undefined;
  }
  if (!parentWorkflow) {
    getLog().warn(
      { parentRunId, workflowName: parent.workflow_name },
      'workflow.parent_resume_workflow_not_found'
    );
    await notifyStuck(`the parent workflow '${parent.workflow_name}' could not be found`);
    return undefined;
  }

  if (!(await meetsRequirements(deps, parent, parentWorkflow, notifyStuck))) return undefined;

  const hydrated = await prepareParentResume(
    deps,
    parent,
    parentWorkflow,
    notifyStuck,
    trigger.childRunId
  );
  if (!hydrated) return undefined;

  getLog().info(
    { parentRunId, childRunId: trigger.childRunId, childStatus: trigger.childStatus },
    'workflow.parent_auto_resume_started'
  );
  try {
    return await executeWorkflow(
      deps,
      platform,
      conversationId,
      parentCwd,
      parentWorkflow,
      parent.user_message ?? '',
      parent.origin ?? undefined,
      {
        ...hydrated,
        onExecutionClaimed,
        codebaseId: parent.codebase_id ?? undefined,
        resolveChildIsolation,
      }
    );
  } catch (err) {
    if (isWorkflowExecutionInterruption(err) || err instanceof WorkflowExecutionHandoffError)
      throw err;

    // Tell the operator, and leave the run's status alone. The resume handed executeWorkflow
    // a claimed run, so a start that threw has already failed it under that claim
    // (`recordStartFailure`) and it stays resumable. A write here would carry no claim, and
    // could fail a run that another execution has since taken over.
    getLog().error(
      { err: err as Error, parentRunId, childRunId: trigger.childRunId },
      'workflow.parent_auto_resume_execute_failed'
    );
    const error = (err as Error).message;
    await notifyStuck(error);
    return { success: false, workflowRunId: parentRunId, error };
  }
}

/**
 * Whether the parent's user meets its workflow's requirements, as the engine's `resume` checks for
 * every other continuation. When not, the parent stays paused with the reason recorded for
 * attention: no wake pass takes a parent that waits on sub-runs, so a resume continues it.
 */
async function meetsRequirements(
  deps: WorkflowDeps,
  parent: WorkflowRun,
  workflow: ResolvedWorkflow,
  notifyStuck: (reason: string) => Promise<void>
): Promise<boolean> {
  try {
    await assertResumeRequirements(deps, workflow, parent);
    return true;
  } catch (error) {
    if (!(error instanceof ResumeRequirementUnmetError)) throw error;
    getLog().warn(
      { err: error, parentRunId: parent.id },
      'workflow.parent_resume_requirement_unmet'
    );
    await recordParentRefusal(deps, parent, { kind: 'requirement_unmet', message: error.message });
    await notifyStuck(error.message);
    return false;
  }
}

/** Keep why the parent was not continued on its row, where attention reads it. */
async function recordParentRefusal(
  deps: WorkflowDeps,
  parent: WorkflowRun,
  refusal: Parameters<typeof continuationRefusal>[1]
): Promise<void> {
  try {
    await deps.store.updateWorkflowRun(parent.id, {
      metadata: {
        [CONTINUATION_REFUSED_METADATA_KEY]: continuationRefusal(parent.metadata, refusal),
      },
    });
  } catch (err) {
    // The caller still tells the operator; only the record attention reads is missing.
    getLog().error(
      { err: err as Error, parentRunId: parent.id },
      'workflow.parent_resume_refusal_record_failed'
    );
  }
}

async function prepareParentResume(
  deps: WorkflowDeps,
  parent: WorkflowRun,
  workflow: ResolvedWorkflow,
  notifyStuck: (reason: string) => Promise<void>,
  childRunId: string | undefined
): Promise<Awaited<ReturnType<typeof hydrateResumableRun>> | undefined> {
  const parentRunId = parent.id;
  try {
    // A continuation by itself: the claim refuses a parent holding a live unknown outcome.
    return await hydrateResumableRun(
      deps,
      parent,
      { kind: 'child', ...(childRunId !== undefined ? { childRunId } : {}) },
      checkoutUse(workflow)
    );
  } catch (err) {
    // Nothing has been mutated yet on a pre-CAS throw (resumeWorkflowRun's CAS is
    // hydrate's last step; a lost CAS throws WorkflowNotResumableError instead) —
    // the parent stays 'paused' and manually resumable, so log and stand down.
    if (err instanceof Error && err.name === 'WorkflowNotResumableError') {
      // Benign race: a concurrent (manual or duplicate) resume won the CAS and
      // now owns the parent. Not an error — no user-facing message (it IS resuming).
      getLog().info({ parentRunId, childRunId }, 'workflow.parent_auto_resume_lost_race');
    } else {
      getLog().error({ err: err as Error, parentRunId }, 'workflow.parent_resume_hydrate_failed');
      await notifyStuck('preparing the parent for resume failed');
    }
    return undefined;
  }
}

async function resolveParentResumeWorkflow(
  deps: WorkflowDeps,
  parent: WorkflowRun,
  cwd: string
): Promise<ResolvedWorkflow | undefined> {
  const continuation = await resolveContinuationWorkflow(deps, parent, cwd);
  if (continuation) return continuation.workflow;
  // Only runs predating source capture may resolve from the live checkout.
  const { workflows } = await discoverWorkflowsWithConfig(cwd, deps.loadConfig, undefined, {
    admittedRun: true,
  });
  return resolveWorkflowName(
    parent.workflow_name,
    workflows.map(entry => entry.workflow)
  );
}

/**
 * A run that stopped executing while paused where the continuation host continues it gives
 * back its resource slot (`releasePausedRunSlot`); its continuation takes one again. Called
 * only once every node of this execution has settled, so nothing of the run still runs.
 */
export async function releaseContinuablePauseSlot(
  deps: WorkflowDeps,
  run: WorkflowRun
): Promise<void> {
  const cursor = continuablePauseCursor(run);
  if (!cursor) return;
  try {
    await deps.store.releasePausedRunSlot(run.id, cursor);
  } catch (err) {
    // Holding the slot is the safe direction: the run stays paused and correct, and its
    // resume takes the slot it still holds.
    getLog().warn(
      { err: err as Error, workflowRunId: run.id },
      'workflow.paused_slot_release_failed'
    );
  }
}
