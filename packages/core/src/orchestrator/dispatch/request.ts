import { continuationInheritsEstate } from '@archon/workflows/schemas/workflow-run';
import * as sqlIsolation from '@archon/core/db/isolation-environments';
import * as sqlWorkflow from '@archon/core/db/workflows';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { isOperatorPaused } from '@archon/workflows/schemas/pause-cause';
import { isWorkflowWaitContext } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import * as workflowDb from '../../db/workflows';
import { RunActionForbiddenError } from '../../operations/run-authorization';
import {
  assertAdoptionWorktreePolicy,
  resolveWorkflowAdoption,
  WorkflowAdoptionError,
} from '../../operations/workflow-adoption';
import type { ResolvedRunContinuation } from '../../operations/workflow-continuation';
import type { WorkflowRequest } from '../../types';
import { createSqlWorkflowOperations } from '../../workflows/sql-host';
import { getLog } from '../agent-log';
import { refuseStart } from '../../operations/workflow/launch-outcome';
import { buildAmbiguousContinuationPrompt } from './resume-prompt';
import type { DispatchAdoption, DispatchScope } from './scope';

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
  const { platform, actor, declaredContinuation } = scope;
  // Resume detection, hoisted above the signature gate ON PURPOSE (#2554).
  //
  // A start continues an existing run implicitly: a plain `/workflow run <name>` on
  // every platform looks up the conversation's resumable run of that workflow. An
  // attention wait is excluded: it is answered, not continued by a new start. With two
  // or more candidates the dispatch continues none: it lists them, the operator names
  // one by id, and the dispatch stops. The signature gate (`runSignatureGates`) has to
  // know about the continuation: gating as for a fresh run wrongly refused a
  // required-input workflow that was merely being continued (the run row already holds
  // its validated inputs, and the caller supplies nothing when they just say "run it"
  // again).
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
    await refuseStart(
      scope,
      'continuation_refused',
      buildAmbiguousContinuationPrompt(platform, workflow.name, read.candidates, scope.userMessage)
    );
    return undefined;
  }
  const { willContinueExistingRun } = read;
  // Past the conflict check, a declared start continues nothing: it is a fresh run. The one
  // run it would not continue (a failed or operator-paused run) is dropped here, so the
  // dispatch neither offers the resume / abandon / force menu, which would drop the
  // declaration, nor resumes that run (#6691).
  if (declaredContinuation) {
    return { resumableRun: null, willContinueExistingRun: false };
  }
  let resumableRun = read.resumableRun;

  if (willContinueExistingRun && resumableRun) {
    try {
      // Continue the row this check read: a running run's resume is pinned to its claim.
      resumableRun = await createSqlWorkflowOperations().resumeWorkflow(resumableRun.id, actor);
    } catch (error) {
      if (!(error instanceof RunActionForbiddenError)) throw error;
      await refuseStart(scope, 'continuation_refused', error.message);
      return undefined;
    }
  }
  return { resumableRun, willContinueExistingRun };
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
  const candidates = await findResumableRuns(scope, request, workflow);
  if (candidates.length > 1) return { kind: 'ambiguous', candidates };
  const resumableRun = candidates[0] ?? null;
  // Whether this dispatch will CONTINUE existing work rather than create a fresh run
  // row. Deliberately the exact negation of the resume/abandon/force menu's condition
  // (`offerResumeChoice`): a candidate that does not `continuesImplicitly` does not
  // continue — it shows that menu and returns. Only a genuine continuation may defer the
  // signature gate, so an invocation that was never going to continue is still refused
  // immediately, with the specific input error rather than a generic menu, and before
  // isolation resolution can create a worktree.
  const willContinueExistingRun =
    resumableRun !== null &&
    Boolean(resumableRun.working_path) &&
    continuesImplicitly(resumableRun);
  return { kind: 'single', resumableRun, willContinueExistingRun };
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
 * The runs this request could continue: the conversation's resumable runs of this workflow,
 * unless the request forces a fresh one. An attention wait is answered rather than
 * continued, and a run with no working path is never continued, so neither is a candidate.
 */
async function findResumableRuns(
  { conversation, codebase }: Pick<DispatchScope, 'conversation' | 'codebase'>,
  request: WorkflowRequest,
  workflow: ResolvedWorkflow
): Promise<readonly WorkflowRun[]> {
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
