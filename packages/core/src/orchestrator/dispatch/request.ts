import { continuationInheritsEstate } from '@archon/workflows/schemas/workflow-run';
import * as sqlIsolation from '@archon/core/db/isolation-environments';
import * as sqlWorkflow from '@archon/core/db/workflows';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { isOperatorPaused } from '@archon/workflows/schemas/pause-cause';
import { isWorkflowWaitContext } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import * as workflowDb from '../../db/workflows';
import { RunActionForbiddenError } from '../../operations/run-authorization';
import { resolveWorkflowAdoption, WorkflowAdoptionError } from '../../operations/workflow-adoption';
import type { ResolvedRunContinuation } from '../../operations/workflow-continuation';
import type { WorkflowRequest } from '../../types';
import { resolveRunWorkflow } from '../../workflows/resolve-run-workflow';
import { createSqlWorkflowOperations } from '../../workflows/sql-host';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import { getLog } from '../agent-log';
import { buildAmbiguousContinuationPrompt } from './resume-prompt';
import type { DispatchAdoption, DispatchScope } from './scope';

/** The workflow the request names; `undefined` after telling the user it cannot run. */
export async function resolveRequestedWorkflow(
  scope: DispatchScope,
  request: WorkflowRequest
): Promise<ResolvedWorkflow | undefined> {
  const { platform, conversationId, runCwd } = scope;
  if (request.kind === 'resume') {
    if (!request.run.working_path) {
      getLog().warn({ runId: request.run.id }, 'orchestrator.resume_missing_working_path');
      await platform.sendMessage(
        conversationId,
        `Cannot resume ${request.run.id}: missing working path.`
      );
      return undefined;
    }
    const resolved = await resolveRunWorkflow(createWorkflowDeps(), request.run, runCwd, platform);
    if (!resolved.ok) {
      await platform.sendMessage(
        conversationId,
        `Cannot continue run \`${request.run.id}\`: ${resolved.message}` +
          (resolved.resumeHint ? ` ${resolved.resumeHint}` : '')
      );
      return undefined;
    }
    return resolved.workflow;
  }
  return request.definition;
}

/**
 * A lane other than in-place inherits a worktree or branch estate; a workflow that opted out of
 * worktrees runs in the parent checkout and has nothing to inherit, so honoring the adoption
 * would mean silently dropping the lane. `workflow` is the definition this start resolved, so
 * admission and dispatch refuse the same adoption with the same reason.
 */
export function assertAdoptionWorktreePolicy(
  { adoptedRun, lane }: NonNullable<DispatchAdoption>,
  workflow: Pick<ResolvedWorkflow, 'name' | 'worktree'>
): void {
  if (lane.kind === 'in-place' || workflow.worktree?.enabled !== false) return;
  throw new WorkflowAdoptionError(
    `Cannot adopt run '${adoptedRun.id}': workflow '${workflow.name}' disables ` +
      'worktrees, so there is no worktree or branch estate to inherit. ' +
      'Drop the adoption or run a worktree-isolated workflow.'
  );
}

export async function resolveDispatchAdoption(
  scope: DispatchScope,
  workflow: ResolvedWorkflow
): Promise<DispatchAdoption | undefined> {
  const { codebase, declaredContinuation } = scope;
  // Between-run continuation (#2747): adoption is validated by the ONE resolver,
  // whatever surface declared it — CLI, API, or chat. A non-terminal target, a
  // cross-codebase id, or a missing estate refuses here, before any worktree is
  // cut; the resolved lane then drives where the run actually executes.
  const adoption =
    declaredContinuation && continuationInheritsEstate(declaredContinuation.stamp.mode)
      ? await resolveWorkflowAdoption({
          deps: {
            getRun: sqlWorkflow.getWorkflowRun,
            getActiveRunByPath: sqlWorkflow.getActiveWorkflowRunByPath,
            findEnvironmentByPath: sqlIsolation.findLatestByCodebaseAndWorkingPath,
          },
          adoptedRunId: declaredContinuation.run.id,
          codebaseId: codebase.id,
          codebasePath: codebase.default_cwd,
          codebaseKind: codebase.kind,
        })
      : undefined;
  if (adoption) assertAdoptionWorktreePolicy(adoption, workflow);
  return adoption;
}

export interface Continuation {
  resumableRun: WorkflowRun | null;
  explicitResumeRequested: boolean;
  willContinueExistingRun: boolean;
}

export type ContinuationRead =
  | ({ kind: 'single' } & Continuation)
  | { kind: 'ambiguous'; candidates: readonly WorkflowRun[] };

/** Which existing run this dispatch continues, if any; `undefined` after a refusal was sent. */
export async function detectContinuation(
  scope: DispatchScope,
  request: WorkflowRequest,
  workflow: ResolvedWorkflow
): Promise<Continuation | undefined> {
  const { platform, conversationId, actor, declaredContinuation } = scope;
  // Resume detection, hoisted above the signature gate ON PURPOSE (#2554).
  //
  // This function continues an existing run in TWO ways: an explicit
  // `/workflow resume <id>` (which carries one run), and an
  // IMPLICIT auto-detection that fires for a plain `/workflow run <name>` on every
  // platform — the lookup that used to live further down, next to the dispatch. An
  // attention wait is excluded from that implicit path: only the explicit form
  // may consume it. With two or more candidates the implicit path continues none: it
  // lists them, the operator names one by id, and the dispatch stops. The signature
  // gate (`runSignatureGates`) still has to know about both continuation forms:
  // gating only against the explicit form wrongly refused a required-input workflow
  // that was merely being continued (the run row already holds its validated inputs,
  // and the caller supplies nothing when they just say "run it" again).
  //
  // It has to be hoisted rather than the gate pushed down: `validateAndResolveIsolation`
  // sits between here and the old lookup site and CREATES WORKTREES, so gating after it
  // would forfeit the pre-cost refusal. This lookup is a single indexed DB read — no
  // worktree, no clone, no AI — so it is safe to do before gating. Its inputs
  // (`conversation.id`, `codebase.id`) are parameters and nothing in the dispatch mutates them.
  const read = await readContinuation(scope, request, workflow);
  // Checked before any candidate is listed or resumed, so a declared start never touches
  // the conversation's other runs.
  const conflict = declaredContinuationConflict(read, declaredContinuation);
  if (conflict) throw new WorkflowAdoptionError(conflict);
  if (read.kind === 'ambiguous') {
    getLog().info(
      {
        workflowName: workflow.name,
        candidateRunIds: read.candidates.map(run => run.id),
        platformType: platform.getPlatformType(),
      },
      'orchestrator.continuation_ambiguous'
    );
    await platform.sendMessage(
      conversationId,
      buildAmbiguousContinuationPrompt(platform, workflow.name, read.candidates, scope.userMessage)
    );
    return undefined;
  }
  const { explicitResumeRequested, willContinueExistingRun } = read;
  // Past the conflict check, a declared start continues nothing: it is a fresh run. The one
  // run it would not continue (a failed or operator-paused run) is dropped here, so the
  // dispatch neither offers the resume / abandon / force menu, which would drop the
  // declaration, nor resumes that run (#6691).
  if (declaredContinuation) {
    return { resumableRun: null, explicitResumeRequested, willContinueExistingRun: false };
  }
  let resumableRun = read.resumableRun;

  if (willContinueExistingRun && resumableRun) {
    try {
      // Continue the row this check read: a running run's resume is pinned to its claim.
      resumableRun = await createSqlWorkflowOperations().resumeWorkflow(resumableRun.id, actor);
    } catch (error) {
      if (!(error instanceof RunActionForbiddenError)) throw error;
      await platform.sendMessage(conversationId, error.message);
      return undefined;
    }
  }
  return { resumableRun, explicitResumeRequested, willContinueExistingRun };
}

/**
 * Why a start that declares another run's continuation cannot go ahead in this conversation,
 * or `undefined` when it can or declares none. Adopt and supersede start a fresh run, and
 * every continuation path forwards only its resume context, so a declaration beside a run the
 * dispatch would continue, or beside several it would list, would be dropped. Read-only: the
 * run route asks before it writes anything, and the dispatch asks again before it lists or
 * resumes a run.
 */
export function declaredContinuationConflict(
  read: ContinuationRead,
  declared: ResolvedRunContinuation | undefined
): string | undefined {
  if (declared === undefined) return undefined;
  const { mode } = declared.stamp;
  const refusal = `Cannot ${mode} run '${declared.run.id}': this conversation`;
  if (read.kind === 'ambiguous') {
    const open = read.candidates.map(run => `'${run.id}' (${run.status})`).join(', ');
    return (
      `${refusal} has several open runs of this workflow: ${open}. Abandon them first, ` +
      `or declare the ${mode} from a conversation with no open run.`
    );
  }
  if (!read.willContinueExistingRun || !read.resumableRun) return undefined;
  return (
    `${refusal} already continues run '${read.resumableRun.id}' (${read.resumableRun.status}). ` +
    `Resume or abandon that run first, or declare the ${mode} from a conversation with no open run.`
  );
}

/**
 * What a dispatch of this request would continue, read without acting on it: the single
 * candidate run (or none), or every candidate when there is more than one. The engine never
 * chooses between candidates; the operator names one by id. The run route's admission asks
 * the same question before it dispatches, and leaves a start that continues a run, or has
 * several to choose from, to the dispatch.
 */
export async function readContinuation(
  scope: Pick<DispatchScope, 'conversation' | 'codebase'>,
  request: WorkflowRequest,
  workflow: ResolvedWorkflow
): Promise<ContinuationRead> {
  const explicitResumeRequested = request.kind === 'resume';
  const candidates = await findResumableRuns(scope, request, workflow);
  if (candidates.length > 1) return { kind: 'ambiguous', candidates };
  const resumableRun = candidates[0] ?? null;
  // Whether this dispatch will CONTINUE existing work rather than create a fresh run
  // row. Deliberately the exact negation of the resume/abandon/force menu's condition
  // (`offerResumeChoice`): a candidate that neither `continuesImplicitly` nor is the explicitly-targeted run does not
  // continue — it shows that menu and returns. Only a genuine continuation may defer the
  // signature gate, so an invocation that was never going to continue is still refused
  // immediately, with the specific input error rather than a generic menu, and before
  // isolation resolution can create a worktree.
  const willContinueExistingRun =
    Boolean(resumableRun?.working_path) &&
    ((resumableRun !== null && continuesImplicitly(resumableRun)) || explicitResumeRequested);
  return { kind: 'single', resumableRun, explicitResumeRequested, willContinueExistingRun };
}

/**
 * A paused run a new request for its workflow continues without asking. An operator
 * pause ends only on an explicit resume, so that run is offered, not continued.
 */
export function continuesImplicitly(run: WorkflowRun): boolean {
  return run.status === 'paused' && !isOperatorPaused(run);
}

/** Whether the dispatch answers this start itself: it continues a run, or lists the candidates. */
export function dispatchAnswersContinuation(read: ContinuationRead): boolean {
  return read.kind === 'ambiguous' || read.willContinueExistingRun;
}

/**
 * The runs this request could continue: the one an explicit resume carries, or the
 * conversation's resumable runs of this workflow unless the request forces a fresh one.
 * An attention wait is only ever continued explicitly, and a run with no working path is
 * never continued, so neither is a candidate for an implicit continuation.
 */
async function findResumableRuns(
  { conversation, codebase }: Pick<DispatchScope, 'conversation' | 'codebase'>,
  request: WorkflowRequest,
  workflow: ResolvedWorkflow
): Promise<readonly WorkflowRun[]> {
  if (request.kind === 'resume') return [request.run];
  if (request.force) return [];
  const runs = await workflowDb.listResumableRunsByParentConversation(
    workflow.name,
    conversation.id,
    codebase.id
  );
  return runs.filter(
    run =>
      Boolean(run.working_path) &&
      !(isWorkflowWaitContext(run.metadata.wait) && run.metadata.wait.kind === 'attention')
  );
}
