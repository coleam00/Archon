import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { isOperatorPaused } from '@archon/workflows/schemas/pause-cause';
import { isWorkflowWaitContext } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import * as workflowDb from '../../db/workflows';
import { RunActionForbiddenError } from '../../operations/run-authorization';
import type { WorkflowRequest } from '../../types';
import { createSqlWorkflowOperations } from '../../workflows/sql-host';
import { getLog } from '../agent-log';
import { buildAmbiguousContinuationPrompt } from './resume-prompt';
import type { DispatchScope } from './scope';

export interface Continuation {
  resumableRun: WorkflowRun | null;
  willContinueExistingRun: boolean;
}

type ContinuationRead =
  | ({ kind: 'single' } & Continuation)
  | { kind: 'ambiguous'; candidates: readonly WorkflowRun[] };

/** Which existing run this dispatch continues, if any; `undefined` after a refusal was sent. */
export async function detectContinuation(
  scope: DispatchScope,
  request: WorkflowRequest,
  workflow: ResolvedWorkflow
): Promise<Continuation | undefined> {
  const { platform, actor } = scope;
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
  if (read.kind === 'ambiguous') {
    getLog().info(
      {
        workflowName: workflow.name,
        candidateRunIds: read.candidates.map(run => run.id),
        platformType: platform.getPlatformType(),
      },
      'orchestrator.continuation_ambiguous'
    );
    await scope.platform.sendMessage(
      scope.conversationId,
      buildAmbiguousContinuationPrompt(platform, workflow.name, read.candidates, scope.userMessage)
    );
    return undefined;
  }
  const { willContinueExistingRun } = read;
  let resumableRun = read.resumableRun;

  if (willContinueExistingRun && resumableRun) {
    try {
      // Continue the row this check read: a running run's resume is pinned to its claim.
      resumableRun = await createSqlWorkflowOperations().resumeWorkflow(resumableRun.id, actor);
    } catch (error) {
      if (!(error instanceof RunActionForbiddenError)) throw error;
      await scope.platform.sendMessage(scope.conversationId, error.message);
      return undefined;
    }
  }
  return { resumableRun, willContinueExistingRun };
}

/**
 * What a dispatch of this request would continue, read without acting on it: the single
 * candidate run (or none), or every candidate when there is more than one. The engine never
 * chooses between candidates; the operator names one by id.
 */
async function readContinuation(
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
