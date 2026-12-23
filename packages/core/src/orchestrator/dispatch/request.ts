import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { isOperatorPaused } from '@archon/workflows/schemas/pause-cause';
import { runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import {
  isWorkflowWaitContext,
  recordedResumeRefusal,
} from '@archon/workflows/schemas/workflow-run';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import * as workflowDb from '../../db/workflows';
import type { WorkflowRequest } from '../../types';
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

/**
 * Which existing run this dispatch continues, if any; `undefined` after the candidates were
 * listed instead. Whether the actor may resume it is `runResume`'s to decide (`continueResume`).
 */
export async function detectContinuation(
  scope: DispatchScope,
  request: WorkflowRequest,
  workflow: ResolvedWorkflow
): Promise<Continuation | undefined> {
  const { platform } = scope;
  // A start continues an existing run implicitly: a plain `/workflow run <name>` on every
  // platform looks up the conversation's resumable run of that workflow. An attention wait is
  // excluded: it is answered, not continued by a new start. With two or more candidates the
  // dispatch continues none: it lists them, the operator names one by id, and the dispatch
  // stops. The lookup is a single indexed DB read, so it runs before anything is started.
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
  return { resumableRun: read.resumableRun, willContinueExistingRun: read.willContinueExistingRun };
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
  // Whether this dispatch will CONTINUE existing work rather than start a fresh run.
  // Deliberately the exact negation of the resume/abandon/force menu's condition
  // (`offerResumeChoice`): a candidate that does not `continuesImplicitly` does not
  // continue — it shows that menu and returns. Only a genuine continuation holds back the
  // supplied inputs' contract violations (`inputsHeldBackByResume`); a fresh start's are
  // refused by `runStart`.
  const willContinueExistingRun = resumableRun !== null && continuesImplicitly(resumableRun);
  return { kind: 'single', resumableRun, willContinueExistingRun };
}

/**
 * A paused run a new request for its workflow continues without asking. An operator
 * pause ends only on an explicit resume, and continuing a run asked to stop would undo the
 * cancel, so either is offered, not continued.
 */
export function continuesImplicitly(run: WorkflowRun): boolean {
  return run.status === 'paused' && !isOperatorPaused(run) && runStopRequest(run) === undefined;
}

/**
 * The runs this request could continue: the conversation's resumable runs of this workflow,
 * unless the request forces a fresh one. An attention wait is answered rather than
 * continued, and a run whose record refuses a resume (`recordedResumeRefusal`: no checkout,
 * retired files, or a workflow source that could not be used) cannot be, so neither is a
 * candidate.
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
      recordedResumeRefusal(run) === undefined &&
      !(isWorkflowWaitContext(run.metadata.wait) && run.metadata.wait.kind === 'attention')
  );
}
